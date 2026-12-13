{{/* Fixed name, not .Chart.Name: the chart is called petriflow-mcp-chart, the objects stay petriflow-mcp. */}}
{{- define "petriflow-mcp.name" -}}
{{- default "petriflow-mcp" .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "petriflow-mcp.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := include "petriflow-mcp.name" . }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/* The component is part of the selector: bundled Valkey shares name and instance and must never match the server. */}}
{{- define "petriflow-mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "petriflow-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end }}

{{- define "petriflow-mcp.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "petriflow-mcp.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "petriflow-mcp.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}

{{- define "petriflow-mcp.valkeyMode" -}}
{{- if not (has .Values.valkey.mode (list "none" "external" "bundled")) }}
{{- fail (printf "valkey.mode must be one of none, external, bundled (got %q)" (toString .Values.valkey.mode)) }}
{{- end }}
{{- .Values.valkey.mode }}
{{- end }}

{{- define "petriflow-mcp.valkeyFullname" -}}
{{- /* 56 + "-valkey" = 63: truncate the base, never the suffix, or a long name collides with the server's. */}}
{{- printf "%s-valkey" (include "petriflow-mcp.fullname" . | trunc 56 | trimSuffix "-") }}
{{- end }}

{{- define "petriflow-mcp.valkeySelectorLabels" -}}
app.kubernetes.io/name: {{ include "petriflow-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: valkey
{{- end }}

{{- define "petriflow-mcp.valkeyLabels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "petriflow-mcp.valkeySelectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* Password Secret of the bundled Valkey as YAML (name, key); empty when auth is off. */}}
{{- define "petriflow-mcp.valkeyBundledPassword" -}}
{{- $auth := .Values.valkey.bundled.auth }}
{{- if $auth.enabled }}
name: {{ default (include "petriflow-mcp.valkeyFullname" .) $auth.existingSecret }}
key: {{ $auth.secretKey }}
{{- end }}
{{- end }}

{{/* The VALKEY_PASSWORD env entry; takes a map with name and key. */}}
{{- define "petriflow-mcp.valkeyPasswordEnv" -}}
- name: VALKEY_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ .name }}
      key: {{ .key }}
{{- end }}

{{/* VALKEY_* env of the server. The chart owns these names, so a clashing user entry fails the render. */}}
{{- define "petriflow-mcp.valkeyEnv" -}}
{{- $mode := include "petriflow-mcp.valkeyMode" . }}
{{- if ne $mode "none" }}
{{- range .Values.env }}
{{- if has .name (list "VALKEY_ADDRESSES" "VALKEY_MODE" "VALKEY_TLS" "VALKEY_USERNAME" "VALKEY_PASSWORD") }}
{{- fail (printf "env must not set %s while valkey.mode is %s: the chart sets it" .name $mode) }}
{{- end }}
{{- end }}
{{- $password := dict }}
{{- if eq $mode "external" }}
{{- $ext := .Values.valkey.external }}
{{- if not $ext.addresses }}
{{- fail "valkey.external.addresses is required when valkey.mode is external" }}
{{- end }}
- name: VALKEY_ADDRESSES
  value: {{ join "," $ext.addresses | quote }}
- name: VALKEY_MODE
  value: {{ ternary "cluster" "standalone" $ext.clusterMode | quote }}
- name: VALKEY_TLS
  value: {{ $ext.tls | quote }}
{{- with $ext.username }}
- name: VALKEY_USERNAME
  value: {{ . | quote }}
{{- end }}
{{- if $ext.passwordSecret.name }}
{{- $password = dict "name" $ext.passwordSecret.name "key" $ext.passwordSecret.key }}
{{- end }}
{{- else }}
- name: VALKEY_ADDRESSES
  value: {{ printf "%s:6379" (include "petriflow-mcp.valkeyFullname" .) | quote }}
- name: VALKEY_TLS
  value: "false"
{{- $password = include "petriflow-mcp.valkeyBundledPassword" . | fromYaml }}
{{- end }}
{{- if $password }}
{{ include "petriflow-mcp.valkeyPasswordEnv" $password }}
{{- end }}
{{- end }}
{{- end }}
