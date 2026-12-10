import groovy.json.JsonSlurper
import groovy.json.JsonOutput
import groovy.transform.Field
import org.codehaus.groovy.ast.AnnotatedNode
import org.codehaus.groovy.ast.ClassCodeVisitorSupport
import org.codehaus.groovy.ast.ClassNode
import org.codehaus.groovy.ast.expr.ClosureExpression
import org.codehaus.groovy.ast.expr.ConstantExpression
import org.codehaus.groovy.ast.expr.ListExpression
import org.codehaus.groovy.ast.expr.MethodCallExpression
import org.codehaus.groovy.ast.expr.StaticMethodCallExpression
import org.codehaus.groovy.ast.stmt.CatchStatement
import org.codehaus.groovy.ast.stmt.ForStatement
import org.codehaus.groovy.control.CompilationUnit
import org.codehaus.groovy.control.Phases
import org.codehaus.groovy.control.MultipleCompilationErrorsException
import org.codehaus.groovy.control.SourceUnit
import org.codehaus.groovy.control.messages.ExceptionMessage
import org.codehaus.groovy.control.messages.SyntaxErrorMessage
import org.codehaus.groovy.control.messages.Message
import org.codehaus.groovy.syntax.SyntaxException

/**
 * Groovy action validator daemon.
 *
 * Reads newline-delimited JSON requests on stdin and writes one JSON response
 * per request to stdout. Two request shapes are accepted:
 *
 *   1. Validate an action (optionally with injected process functions):
 *        {"source": "<normalized action code>",
 *         "functions": [{"name": "who", "body": "{ def u -> ... }"}, ...]}
 *
 *   2. Validate a standalone function body (a Groovy closure):
 *        {"function": "{ def u -> ... }"}
 *
 * Each response is either:
 *   {"ok": true}
 * or
 *   {"ok": false, "issues": [{rule, severity, line, column, message}]}
 *
 * The action `source` is expected to already have Petriflow field references
 * (e.g. "c_active: f.c_active;") normalized to typed declarations
 * (e.g. "Field c_active = null") by the Node side.
 */

// Resolve the lib directory (stripped ActionDelegate + type-checking extension)
// relative to this script's own location.
def scriptFile = new File(getClass().protectionDomain.codeSource.location.toURI().path)
def libDir = new File(scriptFile.parentFile, "lib")
if (!libDir.exists()) {
    // Fallback: relative to the current working directory (dev mode).
    libDir = new File("src/groovy/lib")
}
def delegateSource = new File(libDir, "ActionDelegate.groovy").text
def extensionSource = new File(libDir, "DynamicTypeCheckingExtension.groovy").text

// Type names declared by the stripped delegate. Used to normalize fully-qualified
// NAE type references to the stub names the delegate actually declares.
def stubTypeNames = (delegateSource =~ /(?m)^\s*class\s+([A-Za-z_$][\w$]*)/).collect { it[1] } as Set

// Compile the type-checking extension so it is available to the @CompileStatic
// annotation when the action code is compiled.
def classLoader = new GroovyClassLoader(this.class.classLoader)
classLoader.parseClass(extensionSource)
// The delegate is compiled once here, so each request compiles only its own wrapper.
classLoader.parseClass(delegateSource, "ActionDelegate.groovy")

def slurper = new JsonSlurper()
def reader = new BufferedReader(new InputStreamReader(System.in))
def writer = new BufferedWriter(new OutputStreamWriter(System.out))

// Tells the Node side that initialization is over, so its per-request timeout does not include the cold start.
writer.write(JsonOutput.toJson([ready: true]))
writer.newLine()
writer.flush()

String line
while ((line = reader.readLine()) != null) {
    if (line.trim().isEmpty()) {
        continue
    }
    def result
    try {
        result = validate(line, slurper, stubTypeNames, classLoader)
    } catch (Throwable e) {
        // Errors such as StackOverflowError must not kill the daemon and every queued request with it.
        result = [ok: false, issues: [[rule: "compile", severity: "error",
                message: "Could not compile the code: ${e.class.simpleName}${e.message ? ': ' + e.message : ' (the code is too large or too deeply nested)'}".toString()]]]
    }
    writer.write(JsonOutput.toJson(result))
    writer.newLine()
    writer.flush()
}

def validate(String line, JsonSlurper slurper, Set stubTypeNames, GroovyClassLoader classLoader) {
    def request
    try {
        request = slurper.parseText(line)
    } catch (Exception e) {
        return [ok: false, issues: [[rule: "request", severity: "error", message: "Invalid request JSON: ${e.message}"]]]
    }

    // Mode 1: validate a standalone function body (a Groovy closure).
    if (request.function != null) {
        return compile(functionWrap(normalizeNaeTypeRefs(request.function, stubTypeNames)),
                classLoader, FUNCTION_LINE_OFFSET)
    }

    // Mode 2 (and default): validate an action, optionally with injected functions.
    def source = request.source
    if (source == null) {
        return [ok: false, issues: [[rule: "request", severity: "error", message: "Missing 'source' or 'function' field"]]]
    }
    def functions = request.functions ?: []
    return compile(wrap(normalizeNaeTypeRefs(source, stubTypeNames), functions),
            classLoader, actionLineOffset(functions))
}

// Number of lines in the action wrapper preamble *before* the injected functions.
@Field int ACTION_BASE_LINE_OFFSET = 5

// Number of lines prepended to a standalone function body by functionWrap().
@Field int FUNCTION_LINE_OFFSET = 5

// The action wrapper emits one line per injected function plus one blank line,
// so the total preamble length depends on the number of functions.
int actionLineOffset(List functions) {
    return ACTION_BASE_LINE_OFFSET + functions.size() + 1
}

// Calls that the groovy-macro, groovy-astbuilder and groovy-ginq global transformations pick up by name. They re-extract
// and re-parse source text at compile time (a non-BMP character on the line even crashes the compiler: "BUG! exception
// in phase 'conversion'"), a path the annotation guard cannot see, and no Petriflow action uses them.
@Field Set<String> FORBIDDEN_CALLS = ["macro", "buildFromCode", "buildFromString", "buildFromSpec", "GQ", "GQL"] as Set

// The one annotation the wrapper puts on its own class, exactly as wrap() and functionWrap() write it.
boolean isWrapperAnnotation(annotation) {
    if (!(annotation.classNode.name in ["CompileStatic", "groovy.transform.CompileStatic"])) return false
    def members = annotation.members
    def extensions = members.extensions
    return members.size() == 1 && extensions instanceof ListExpression && extensions.expressions.size() == 1 &&
            extensions.expressions[0] instanceof ConstantExpression &&
            extensions.expressions[0].value == "DynamicTypeCheckingExtension"
}

// Compiling runs code: an annotation can name an AST transformation (@ASTTest, @Grab, ...)
// that executes while the compiler works, before any compile error is reported. So the
// source is only parsed first (SourceUnit.parse/convert build the AST and run no
// transformation) and every annotation is rejected, except the @CompileStatic that the
// wrapper itself puts on ActionScript. The compiler runs only if nothing was rejected.
def forbiddenAnnotations(String wrapped, int lineOffset) {
    def source = SourceUnit.create("ActionScript.groovy", wrapped)
    try {
        source.parse()
        source.completePhase()
        source.nextPhase()
        source.convert()
    } catch (MultipleCompilationErrorsException e) {
        return e.errorCollector.errors.collect { err -> toIssue(err, lineOffset) }
    }

    def issues = []
    def reject = { AnnotatedNode node, ClassNode owner ->
        node.annotations.each { annotation ->
            // Names are not resolved yet, so the wrapper's annotation still has its short name. Name and members must
            // both match: a class the user declares as ActionScript must not borrow the exemption.
            boolean wrapper = node.is(owner) && owner.name == "ActionScript" && isWrapperAnnotation(annotation)
            if (!wrapper) {
                issues << [rule: "compile", severity: "error",
                           line: Math.max(annotation.lineNumber - lineOffset, 1), column: annotation.columnNumber,
                           message: "Annotations are not allowed in Petriflow actions: @${annotation.classNode.nameWithoutPackage}".toString()]
            }
        }
    }

    // Annotated imports are how @Grab is written on an import.
    def module = source.AST
    (module.imports + module.starImports + module.staticImports.values() + module.staticStarImports.values())
            .each { reject(it, null) }

    module.classes.each { ClassNode owner ->
        new ClassCodeVisitorSupport() {
            @Override
            protected SourceUnit getSourceUnit() { source }

            @Override
            void visitAnnotations(AnnotatedNode node) {
                reject(node, owner)
                super.visitAnnotations(node)
            }

            // The base visitor skips annotations on closure, for-loop and catch parameters.
            @Override
            void visitClosureExpression(ClosureExpression expression) {
                expression.parameters?.each { visitAnnotations(it) }
                super.visitClosureExpression(expression)
            }

            @Override
            void visitForLoop(ForStatement statement) {
                visitAnnotations(statement.variable)
                super.visitForLoop(statement)
            }

            @Override
            void visitMethodCallExpression(MethodCallExpression call) {
                rejectCall(call.methodAsString, call)
                super.visitMethodCallExpression(call)
            }

            @Override
            void visitStaticMethodCallExpression(StaticMethodCallExpression call) {
                rejectCall(call.method, call)
                super.visitStaticMethodCallExpression(call)
            }

            private void rejectCall(String name, expression) {
                if (name in FORBIDDEN_CALLS) {
                    issues << [rule: "compile", severity: "error",
                               line: Math.max(expression.lineNumber - lineOffset, 1), column: expression.columnNumber,
                               message: "Calling ${name} is not allowed in Petriflow actions".toString()]
                }
            }

            @Override
            void visitCatchStatement(CatchStatement statement) {
                visitAnnotations(statement.variable)
                super.visitCatchStatement(statement)
            }
        }.visitClass(owner)
    }
    return issues
}

def compile(String wrapped, GroovyClassLoader classLoader, int lineOffset) {
    def forbidden = forbiddenAnnotations(wrapped, lineOffset)
    if (!forbidden.isEmpty()) {
        return [ok: false, issues: forbidden]
    }

    def cu = new CompilationUnit(classLoader)
    cu.addSource("ActionScript.groovy", wrapped)

    try {
        cu.compile(Phases.CLASS_GENERATION)
        return [ok: true]
    } catch (MultipleCompilationErrorsException e) {
        def issues = e.errorCollector.errors.collect { err -> toIssue(err, lineOffset) }
        return [ok: false, issues: issues]
    } catch (Throwable e) {
        return [ok: false, issues: [[rule: "compile", severity: "error", message: "Unexpected error: ${e.message ?: e.class.simpleName}".toString()]]]
    }
}

// The stripped delegate keeps every stub domain type in the default package,
// while NAE code may reference them by their fully-qualified name (for example
// com.netgrif.application.engine.objects.workflow.domain.menu.MenuItemBody).
// Rewrite those references to the declared stub simple name. Only names the
// delegate actually declares are rewritten, so unknown NAE classes still fail
// to resolve. The replacement keeps the line count, so line numbers stay valid.
def normalizeNaeTypeRefs(String source, Set stubTypeNames) {
    def pattern = /(?<![\w$])com\.netgrif\.application\.engine(?:\.[A-Za-z_$][\w$]*)*\.([A-Za-z_$][\w$]*)/
    return source.replaceAll(pattern) { match -> stubTypeNames.contains(match[1]) ? match[1] : match[0] }
}

def wrap(String source, List functions) {
    def sb = new StringBuilder()
    sb << "import groovy.transform.CompileStatic\n\n"
    sb << "@CompileStatic(extensions = [\"DynamicTypeCheckingExtension\"])\n"
    sb << "class ActionScript extends ActionDelegate {\n"
    // Inject process functions as methods so they resolve under static
    // compilation. Function bodies are Groovy closures ("{ def a, def b -> ... }"),
    // so we rewrite the closure header into a method signature.
    functions.each { fn ->
        sb << methodFromClosure(fn.name, fn.body)
    }
    sb << "\n    void run() {\n"
    sb << source
    sb << "\n    }\n"
    sb << "}\n"
    return sb.toString()
}

// Rewrites a closure body of the form "{ def a, def b -> BODY }" (params may
// span multiple lines) into an equivalent method "def name(def a, def b) { BODY }".
def methodFromClosure(String name, String body) {
    def trimmed = body.trim()
    if (!trimmed.startsWith("{")) {
        // Not a closure with an obvious header; fall back to a no-arg def method
        // wrapping the raw body (best effort — will likely fail to compile).
        return "    def ${name}() { ${body} }\n"
    }
    // Strip the outer braces.
    def inner = trimmed.substring(1, trimmed.length() - 1).trim()
    def arrow = inner.indexOf("->")
    if (arrow < 0) {
        // No params: "{ BODY }".
        return "    def ${name}() { ${inner} }\n"
    }
    def params = inner.substring(0, arrow).trim()
    def methodBody = inner.substring(arrow + 2).trim()
    if (params.isEmpty()) {
        return "    def ${name}() { ${methodBody} }\n"
    }
    // The closure params are typically "def a, def b" — use them directly as a
    // method parameter list (with `def` they are dynamically typed).
    return "    def ${name}(${params}) { ${methodBody} }\n"
}

// Wraps a standalone function body (a closure) so it can be compiled in isolation.
// Uses the same closure-to-method transformation as injected functions, and adds
// a dummy run() so the class surfaces the method via static checking.
def functionWrap(String body) {
    def method = methodFromClosure("\$fn", body)
    return """import groovy.transform.CompileStatic

@CompileStatic(extensions = ["DynamicTypeCheckingExtension"])
class ActionScript extends ActionDelegate {
${method}
    void run() { }
}
"""
}

def toIssue(Object err, int lineOffset) {
    if (err instanceof SyntaxErrorMessage) {
        def cause = err.cause
        if (cause instanceof SyntaxException) {
            def line = cause.line - lineOffset
            def message = cause.message?.replaceAll(/\s*@ line \d+, column \d+\.?\s*$/, "")?.trim()
            return [
                rule: "compile",
                severity: "error",
                line: line > 0 ? line : 1,
                column: cause.startColumn,
                message: message
            ]
        }
        return [rule: "compile", severity: "error", message: cause?.message ?: err.toString()]
    }
    if (err instanceof ExceptionMessage) {
        return [rule: "compile", severity: "error", message: "${err.cause.class.simpleName}: ${err.cause.message}".toString()]
    }
    if (err instanceof Message) {
        return [rule: "compile", severity: "error", message: err.toString()]
    }
    return [rule: "compile", severity: "error", message: err.toString()]
}
