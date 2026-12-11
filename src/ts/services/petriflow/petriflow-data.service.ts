import storage, {StorageService} from "./storage.service";
import petriflowVersionService, {type PetriflowVersionService} from "./petriflow-version.service";
import fs from "node:fs";
import path from "node:path";
import {getSingleton} from "../core/singleton-registry.service";
import {getLogger} from "../core/logger.service";

const ELEMENT_DESCRIPTIONS: Record<string, string> = {
  transaction: "Transaction definition",
  data: "Data field definition",
  function: "Function definition",
  role: "Role definition",
  mapping: "Mapping definition",
  transition: "Transition definition",
  place: "Place definition",
  arc: "Arc definition",
  i18n: "Internationalization strings",
  processEvents: "Process events",
  caseEvents: "Case events",
  document: "Root document element",
};

type LatestVersionProvider = Pick<PetriflowVersionService, "resolveVersion">;

export interface ListedElement {
  name: string;
  description: string;
}

export interface ListedAction {
  name: string;
  signature: string;
  description: string;
}

export interface ListedComponent {
  name: string;
  names: string[];
  fieldTypes: string[];
  description: string;
  whenToUse: string;
}

export interface ListedExample {
  name: string;
  app: string;
  description: string;
}

export class PetriflowDataService {
  constructor(
    private readonly fileStorage: StorageService = storage,
    private readonly versionProvider: LatestVersionProvider = petriflowVersionService,
  ) {
  }

  getSchemaXsd(version: string): string {
    return this.readRequired(version, "petriflow.schema.xsd");
  }

  getOverview(version: string): string {
    return this.readRequired(version, "overview.md");
  }

  listElements(version: string): ListedElement[] {
    const resolvedVersion = this.resolveVersion(version);
    return this.fileStorage.listVersionFiles(resolvedVersion, "elements")
      .filter((file) => file.endsWith(".xsd"))
      .map((file) => {
        const name = path.basename(file, ".xsd");
        return {name, description: ELEMENT_DESCRIPTIONS[name] ?? ""};
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getElement(version: string, name: string): string {
    return this.readRequired(version, `elements/${name}.xsd`);
  }

  listActions(version: string): ListedAction[] {
    const actions = this.readJsonRecord(version, "actions-definitions.json");
    return Object.keys(actions).map((name) => {
      const action = actions[name] as Record<string, any>;
      if (Array.isArray(action.alts)) {
        return action.alts.map((alternative: Record<string, any>, index: number) => ({
          name: `${name}-${index}`,
          signature: alternative.signature,
          description: alternative.description,
        }));
      }
      if (action.dslChain && typeof action.dslChain === "object") {
        return Object.keys(action.dslChain).map((chain) => ({
          name: `${name}-${chain}`,
          signature: action.dslChain[chain].signature,
          description: action.dslChain[chain].description,
        }));
      }
      return [{name, signature: action.signature, description: action.description}];
    }).flat();
  }

  getAction(version: string, name: string): Record<string, any> {
    const actions = this.readJsonRecord(version, "actions-definitions.json");
    const action = this.resolveAction(actions, name);
    if (!action || typeof action !== "object") {
      throw new Error(`Action ${name} not found`);
    }
    return {...action, name};
  }

  /**
   * Resolves a base action name, a numbered alternative (`choose-1`), or a DSL chain entry (`chain-then`).
   * The most specific matching base name wins, and an exact top-level name always takes precedence.
   */
  private resolveAction(actions: Record<string, any>, name: string): Record<string, any> | undefined {
    if (Object.hasOwn(actions, name)) {
      return actions[name];
    }

    let resolved: Record<string, any> | undefined;
    let resolvedBaseLength = 0;
    for (const [base, definition] of Object.entries(actions)) {
      if (!definition || typeof definition !== "object" || !name.startsWith(`${base}-`)) {
        continue;
      }
      const suffix = name.slice(base.length + 1);
      let candidate: Record<string, any> | undefined;
      if (Array.isArray(definition.alts) && /^\d+$/.test(suffix)) {
        candidate = definition.alts[Number(suffix)];
      } else if (definition.dslChain && typeof definition.dslChain === "object"
        && Object.hasOwn(definition.dslChain, suffix)) {
        candidate = definition.dslChain[suffix];
      }
      if (candidate && typeof candidate === "object" && base.length > resolvedBaseLength) {
        resolved = candidate;
        resolvedBaseLength = base.length;
      }
    }
    return resolved;
  }

  listComponents(version: string): ListedComponent[] {
    const components = this.readOptionalJsonRecord(version, "components-definitions.json");
    if (components === undefined) return [];
    return Object.keys(components).map((name) => {
      const component = components[name] as Record<string, any>;
      return {
        name,
        names: component.names ?? [],
        fieldTypes: component.fieldTypes ?? [],
        description: component.description,
        whenToUse: component.whenToUse,
      };
    });
  }

  getComponent(version: string, name: string): Record<string, any> {
    const components = this.readOptionalJsonRecord(version, "components-definitions.json");
    if (components === undefined) {
      throw new Error(`Components are not available for version ${this.resolveVersion(version)}`);
    }
    const component = components[name];
    if (!component || typeof component !== "object") {
      throw new Error(`Component ${name} not found`);
    }
    return {...component, name};
  }

  listExamples(version: string): ListedExample[] {
    const resolvedVersion = this.resolveVersion(version);
    return this.fileStorage.listVersionFiles(resolvedVersion, "examples")
      .filter((appDir) => fs.existsSync(path.join(appDir, "manifest.json")))
      .map((appDir) => {
        const manifest = JSON.parse(fs.readFileSync(path.join(appDir, "manifest.json"), "utf8"));
        const appName = path.basename(appDir);
        return manifest.processes.map((process: any) => ({
          // The name is what `getExample` opens (`<app>/<name>.xml`): the file name, not the process id, which differs
          // for many examples (id `address_2` is stored in `address.xml`). An entry without a file falls back to its id.
          name: typeof process.file === "string" && process.file ? path.basename(process.file, ".xml") : process.id,
          app: appName,
          description: process.description,
        }));
      })
      .flat()
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getExample(version: string, app: string, example: string): string {
    return this.readRequired(version, path.join("examples", app, `${example}.xml`));
  }

  private readRequired(version: string, relativePath: string): string {
    const resolvedVersion = this.resolveVersion(version);
    const content = this.fileStorage.readVersionFile(resolvedVersion, relativePath);
    if (content === undefined) {
      throw new Error(`Petriflow file ${relativePath} not found for version ${resolvedVersion}`);
    }
    return content;
  }

  private readJsonRecord(version: string, relativePath: string): Record<string, any> {
    return this.parseJsonRecord(this.readRequired(version, relativePath), relativePath);
  }

  /** Reads a JSON record that an installed release may not publish at all. */
  private readOptionalJsonRecord(version: string, relativePath: string): Record<string, any> | undefined {
    const resolvedVersion = this.resolveVersion(version);
    if (!this.fileStorage.hasVersion(resolvedVersion)) {
      throw new Error(`Petriflow version ${resolvedVersion} is not installed`);
    }
    const content = this.fileStorage.readVersionFile(resolvedVersion, relativePath);
    return content === undefined ? undefined : this.parseJsonRecord(content, relativePath);
  }

  private parseJsonRecord(content: string, relativePath: string): Record<string, any> {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${relativePath} must contain a JSON object`);
    }
    return parsed as Record<string, any>;
  }

  private resolveVersion(version: string): string {
    return this.versionProvider.resolveVersion(version);
  }
}

const petriflowDataService = getSingleton(
  "netgrif.petriflow.ai/petriflow-data",
  () => new PetriflowDataService(),
);
export default petriflowDataService;
