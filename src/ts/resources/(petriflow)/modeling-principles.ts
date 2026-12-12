import modelingPrinciplesService from "../../services/petriflow/modeling-principles.service";

export const metadata = {
  name: "modeling-principles",
  title: "Petriflow Modeling Principles",
  description: "Principles for designing Petriflow processes and applications, independent of the Petriflow version",
  mimeType: "text/markdown",
};

export default function getModelingPrinciples(): string {
  return modelingPrinciplesService.get();
}
