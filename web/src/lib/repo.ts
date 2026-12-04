import { repository } from "../../package.json";

const url = typeof repository === "string" ? repository : repository.url;

/** Canonical repository URL, from `repository` in package.json. */
export const REPO_URL = url.replace(/^git\+/, "").replace(/\.git$/, "");
