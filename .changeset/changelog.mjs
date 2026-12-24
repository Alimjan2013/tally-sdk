import { execFileSync } from "node:child_process";
import changelog from "@changesets/cli/changelog";

// Each line links its pull request, where the details are. Squash merges end their subject with "(#12)".
export default {
  ...changelog,
  getReleaseLine: async ({ summary, commit }) => {
    const subject = commit ? execFileSync("git", ["log", "-1", "--format=%s", commit], { encoding: "utf8" }) : "";
    const pr = subject.match(/\(#(\d+)\)\s*$/)?.[1];
    return `- ${summary.trim()}${pr ? ` ([#${pr}](https://github.com/Alimjan2013/tally-sdk/pull/${pr}))` : ""}`;
  },
};
