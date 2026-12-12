import modelingPrinciplesService from "../services/petriflow/modeling-principles.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const metadata = readOnlyTool(
  "get_modeling_principles",
  "Petriflow modeling principles",
  "Principles for designing Petriflow processes and applications: atomic transitions, one case per runtime element, " +
  "cohesion, communication between cases, patterns and a review checklist. Independent of the Petriflow version.",
);

export default async function getModelingPrinciples(): Promise<string> {
  return modelingPrinciplesService.get();
}
