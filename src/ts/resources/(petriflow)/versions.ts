import petriflowVersionService from "../../services/petriflow/petriflow-version.service";
import {textResource, type TextResourceResult} from "../../services/mcp/resource-content";
import {getLogger} from "../../services/core/logger.service";

export const metadata = {
  name: "petriflow-versions",
  title: "Petriflow language versions",
  description: "List available Petriflow language releases",
  mimeType: "application/json",
};

export default function listVersions(): TextResourceResult {
  return textResource("petriflow://versions", metadata, JSON.stringify({versions: petriflowVersionService.listVersions()}, null, 2));
}
