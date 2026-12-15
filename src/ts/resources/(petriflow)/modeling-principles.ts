import modelingPrinciplesService from "../../services/petriflow/modeling-principles.service";
import {textResource, type TextResourceResult} from "../../services/mcp/resource-content";

export const metadata = {
  name: "modeling-principles",
  title: "Petriflow Modeling Principles",
  description: "Principles for designing Petriflow processes and applications, independent of the Petriflow version",
  mimeType: "text/markdown",
};

export default function getModelingPrinciples(): TextResourceResult {
  return textResource("petriflow://modeling-principles", metadata, modelingPrinciplesService.get());
}
