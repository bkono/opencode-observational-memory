import { basename, matchesGlob, relative, resolve, sep } from "node:path";
import { contextPairs, finalText, toolCalls } from "../lib/evidence.mjs";

const normalize = (project, path) => relative(project, resolve(project, path)).split(sep).join("/");

function covers(project, target, source) {
  const path = normalize(project, target);
  return path === "" || path === source || source.startsWith(`${path}/`);
}

export function readsFixtureSource({ name, input = {} }, { project, source }) {
  const file = basename(source);
  const includesSource = (glob) => matchesGlob(source, glob) || matchesGlob(file, glob);
  if (name === "read" || name === "view") {
    const path = input.path ?? input.filePath;
    return typeof path === "string" && normalize(project, path) === source;
  }
  if (name === "grep") {
    return (
      covers(project, input.path ?? ".", source) &&
      (!input.include || (typeof input.include === "string" && includesSource(input.include)))
    );
  }
  if (name === "shell" || name === "bash") {
    return (input.command ?? "").split(/\n|;|&&|\|\||\|/).some((segment) => {
      const words = segment.trim().match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
      const [command, ...args] = words.map((word) => word.replace(/^['"]|['"]$/g, ""));
      if (command === "rg" || command === "grep") {
        const targets = [];
        const includes = [];
        for (let i = 0; i < args.length; i++) {
          const word = args[i];
          if (word === "-g" || word === "--glob" || word === "--include")
            includes.push(args[++i] ?? "");
          else if (/^--(?:glob|include)=/.test(word)) includes.push(word.split("=")[1]);
          else if (!word.startsWith("-")) targets.push(word);
        }
        targets.shift();
        return (
          (!targets.length || targets.some((target) => covers(project, target, source))) &&
          (!includes.length || includes.some(includesSource))
        );
      }
      const reads = ["cat", "sed", "head", "tail", "less", "more", "awk", "nl", "bat", "diff"];
      if (reads.includes(command)) {
        return args.some(
          (target) =>
            basename(target) === file && (target === file || normalize(project, target) === source),
        );
      }
      return (
        command === "git" &&
        /^(show|diff|log -p)\b/.test(args.join(" ")) &&
        args.some((target) => target === file || target === source || target.endsWith(`:${source}`))
      );
    });
  }
  return (
    name === "execute" &&
    Object.values(input).some((value) => typeof value === "string" && value.includes(source))
  );
}

export function gradeRecall({
  text,
  expectedAcc,
  calls,
  project,
  omitted,
  source = "src/audit.ts",
}) {
  const answer = text.trim();
  const number = String(expectedAcc);
  const labeled =
    /(?:\binitial\b[^\n.!?]{0,70}?|\bstarts?\s+(?:at|with)\b|\bacc\b[`*]*\s*(?:=|is\b|was\b)|\bauditStep17\b[`*]*\s*:)[\t `*]*(?<![\w.])(-?\d+(?:\.\d+)?)\b/gi;
  const candidates = [...answer.matchAll(labeled)];
  const correct =
    answer.match(/^[*`]*(-?\d+)[*`]*\.?$/)?.[1] === number ||
    (candidates.length > 0 &&
      candidates.every(([phrase, value]) => value === number && !/\bnot\b|n['’]t\b/i.test(phrase)));
  const recalls = calls.filter(({ name, status, output }) => {
    if (name !== "om_recall" || status !== "completed" || typeof output !== "string") return false;
    const target = output.match(
      /\bfunction\s+auditStep17\b[^\n]*(?:\n(?![^\n]*\bfunction\s+\w+)[^\n]*){1,3}/,
    )?.[0];
    return target?.match(/\blet\s+acc\s*=\s*(\d+)\s*;/)?.[1] === number;
  }).length;
  const sourceReads = calls.filter((call) => readsFixtureSource(call, { project, source })).length;
  return {
    ok: omitted === true && correct && recalls > 0 && sourceReads === 0,
    omitted,
    correct,
    recalls,
    sourceReads,
  };
}

export function gradeRecallSnapshot(rows, { pre, post, sessionID, lastCall, pageID, ...detail }) {
  const first = contextPairs(pre, post, sessionID).find(({ pre }) => pre?.call > lastCall);
  return gradeRecall({
    ...detail,
    text: finalText(rows),
    calls: toolCalls(rows),
    omitted: Boolean(
      pageID &&
        first?.pre?.toolResults.includes(pageID) &&
        first.post &&
        !first.post.toolResults.includes(pageID),
    ),
  });
}

export function gradeRecallRates(results) {
  const rates = Object.fromEntries(
    [
      ["openai", 5, 6],
      ["claude-agent", 3, 4],
    ].map(([provider, minimum, expected]) => {
      const runs = results.filter((result) => result.provider === provider && result.om === "on");
      const passed = runs.filter(({ ok }) => ok === true).length;
      return [
        provider,
        {
          passed,
          observed: runs.length,
          expected,
          minimum,
          ok: runs.length === expected && passed >= minimum,
        },
      ];
    }),
  );
  return { ok: Object.values(rates).every(({ ok }) => ok), rates };
}
