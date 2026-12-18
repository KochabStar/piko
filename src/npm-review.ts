import { createInterface } from "node:readline/promises";
import { plainText } from "./terminal-style.ts";
import { fail, publicEndpoint } from "./util.ts";
import type { NpmScriptReview } from "./ops/context.ts";

type Choices = Parameters<NpmScriptReview>[1];

export function scriptReviewText(spec: string, choices: Choices): string {
  const lines = [`Install scripts for ${plainText(spec)}`];
  for (const [index, item] of choices.entries()) {
    const role =
      spec === `npm:${item.name}@${item.version}` &&
      item.path === "node_modules/" + item.name
        ? "CLI"
        : "dependency";
    lines.push(
      plainText(
        `  [${index + 1}] ${item.name}@${item.version} (${role})  ${item.path}`,
      ),
      plainText(`      ${publicEndpoint(item.resolved)}`),
    );
    for (const [event, command] of Object.entries(item.events))
      lines.push(plainText(`      ${event}  ${JSON.stringify(command)}`));
  }
  lines.push(
    "Scripts run with your permissions. External effects cannot be undone.",
  );
  return lines.join("\n");
}

export function scriptSelection(
  choices: Choices,
  answer: string,
): string[] | undefined {
  const text = answer.trim();
  if (!text || /^no?$/i.test(text)) return [];
  if (choices.length === 1 && /^y(es)?$/i.test(text))
    return [choices[0]!.binding];
  if (!/^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/.test(text)) return;
  const selected = new Set(text.split(",").map(Number));
  if ([...selected].some((n) => n > choices.length)) return;
  return choices.filter((_, i) => selected.has(i + 1)).map((s) => s.binding);
}

export const reviewNpmScripts: NpmScriptReview = async (spec, choices) => {
  console.error(scriptReviewText(spec, choices));
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  const cancel = new AbortController();
  prompt.once("SIGINT", () => cancel.abort());
  prompt.once("close", () => cancel.abort());
  try {
    const question =
      choices.length === 1
        ? "Run install scripts for this exact package? [y/N] "
        : "Packages to approve (comma-separated numbers, Enter to skip): ";
    for (;;) {
      const answer = await prompt.question(question, { signal: cancel.signal });
      const selected = scriptSelection(choices, answer);
      if (selected) return selected;
      console.error("Invalid selection. No scripts approved.");
    }
  } catch (error) {
    if (cancel.signal.aborted) fail("npm script review cancelled");
    throw error;
  } finally {
    prompt.close();
  }
};
