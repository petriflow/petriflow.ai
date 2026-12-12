import fs from "node:fs";
import path from "node:path";
import {paths} from "../core/paths";
import {getSingleton} from "../core/singleton-registry.service";

/** The one source of the modeling principles: a reference file of the create-process skill, relative to the skills dir. */
export const MODELING_PRINCIPLES_FILE = "create-process/references/modeling-principles.md";

/** Reads the modeling principles once and keeps the text; a failed read is not cached, so a later call can succeed. */
export class ModelingPrinciplesService {
  private text?: string;

  constructor(private readonly skillsDir: string = paths.skillsDir) {
  }

  get(): string {
    if (this.text === undefined) {
      try {
        this.text = fs.readFileSync(path.join(this.skillsDir, MODELING_PRINCIPLES_FILE), "utf8");
      } catch {
        throw new Error("Modeling principles are not available");
      }
    }
    return this.text;
  }
}

const modelingPrinciplesService = getSingleton(
  "netgrif.petriflow.ai/modeling-principles",
  () => new ModelingPrinciplesService(),
);
export default modelingPrinciplesService;
