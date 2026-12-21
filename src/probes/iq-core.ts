// Deterministic IQ task generator, grader, scorer, and drift detector.
// Ported from HoneyMeta/ccfingerprint v2.11.0 (src/iq.js), MIT License.
// Copyright (c) 2026 HoneyMeta — see LICENSE for full notice.

import { createHash, randomInt } from "node:crypto";

export const IQ_VERSION = 1;
export const IQ_LEVELS = ["quick", "standard", "full"] as const;
export const EFFORT_UNSET = "unset";
export const EFFORT_NONE = "none";
export const EFFORT_DEFAULT = "default";
export type IqLevel = (typeof IQ_LEVELS)[number];

export function isThinkingOffEffort(effort: string | undefined): boolean {
  return effort === "off" || effort === EFFORT_NONE || effort === EFFORT_UNSET;
}
export type IqLang = "en" | "zh";
export type IqGrade = "int" | "list" | "exact" | "set" | "weekday";
export type IqVerdict = "trustworthy" | "questionable" | "untrustworthy";

export type IqTask = {
  id: string;
  kind: string;
  level: 1 | 2 | 3;
  zh: string;
  en: string;
  answer: string;
  grade: IqGrade;
};

export type IqTaskMeta = {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  latencyMs?: number;
  error?: string;
};

export type IqTaskResult = {
  id: string;
  pass: boolean;
  meta: IqTaskMeta;
};

export type IqDriftItem = {
  kind: "iq-score" | "iq-reasoning" | "iq-verdict";
  strong: boolean;
  message: string;
};

export type IqFlag = {
  kind: string;
  strong: boolean;
  note?: boolean;
  message: string;
};

export type IqScoreSummary = {
  score: number | null;
  l1: number | null;
  l2: number | null;
  l3: number | null;
  errors: number;
  calls: number;
  inconclusive: boolean;
  reasoningReported: boolean;
  reasoningMedian: number | null;
  reasoningZeroShare: number | null;
  medianCompletion: number | null;
  tokensPerSecond: number | null;
  verdict: IqVerdict;
  flags: IqFlag[];
};

export const IQ_SYSTEM_PROMPT: Record<IqLang, string> = {
  zh: "这是一次模型能力检测。不要使用任何工具、代码执行或搜索，只靠你自己的推理。可以写出推理过程，但最后必须单独一行写 \"ANSWER: <答案>\"。",
  en: "This is a model capability check. Do not use tools, code execution or search; rely on your own reasoning. You may show your work, but the last line must be \"ANSWER: <answer>\".",
};

const TAIL: Record<IqLang, string> = {
  zh: "\n\n最后单独一行写 ANSWER: <答案>",
  en: "\n\nEnd with a single line ANSWER: <answer>",
};

const WEEKDAYS_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const WEEKDAYS_ZH = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;
const DAY_MS = 86_400_000;
const SYLLABLES = ["ka", "lo", "mi", "ne", "ru", "so", "ta", "vi", "ze", "po", "qu", "da", "fe", "gi", "ho", "bu", "xe", "wo", "ly", "ce"] as const;
const NAMES = ["Ann", "Ben", "Cyd", "Dee", "Eli", "Fay"] as const;
const COLORS = ["amber", "cobalt", "crimson", "olive", "silver", "teal", "violet", "ochre"] as const;
const ANIMALS = ["heron", "otter", "lynx", "falcon", "badger", "marten", "ibis", "gecko"] as const;
const CHARS_PER_TOKEN = 3;

type Rng = () => number;
type GeneratedTask = Omit<IqTask, "id" | "kind" | "level">;
type GeneratorDef = { levels: readonly (1 | 2 | 3)[]; gen: (r: Rng, level: 1 | 2 | 3) => GeneratedTask };

function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function hashSeed(...parts: readonly (string | number)[]): number {
  let h = 2_166_136_261;
  for (const ch of parts.join("|")) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16_777_619);
  }
  return h >>> 0;
}

const randInt = (r: Rng, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T,>(r: Rng, arr: readonly T[] | string): T | string => arr[Math.floor(r() * arr.length)];
const pickItem = <T,>(r: Rng, arr: readonly T[]): T => arr[Math.floor(r() * arr.length)];
const pickChar = (r: Rng, chars: string): string => chars[Math.floor(r() * chars.length)];
const digits = (r: Rng, n: number): string =>
  String(randInt(r, 1, 9)) + Array.from({ length: n - 1 }, () => randInt(r, 0, 9)).join("");
const isoDate = (t: number): string => new Date(t).toISOString().slice(0, 10);

function shuffle<T>(r: Rng, arr: readonly T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function randomSeed(): number {
  return randomInt(1, 2 ** 31 - 1);
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

function modPow(base: number, exp: number, mod: number): bigint {
  let result = 1n;
  let b = BigInt(base) % BigInt(mod);
  let e = BigInt(exp);
  const m = BigInt(mod);
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function pseudoWords(r: Rng, n: number, options: { minSyl?: number; maxSyl?: number } = {}): string[] {
  const { minSyl = 1, maxSyl = 4 } = options;
  const set = new Set<string>();
  while (set.size < n) {
    set.add(Array.from({ length: randInt(r, minSyl, maxSyl) }, () => pickItem(r, SYLLABLES)).join(""));
  }
  return [...set];
}

const GENERATORS: Record<string, GeneratorDef> = {
  mul: {
    levels: [1, 2, 3],
    gen(r, level) {
      const [da, db] = ({ 1: [3, 3], 2: [5, 4], 3: [9, 8] } as const)[level];
      const a = digits(r, da);
      const b = digits(r, db);
      const answer = (BigInt(a) * BigInt(b)).toString();
      return { zh: `计算 ${a} × ${b} 的精确值。`, en: `Compute the exact value of ${a} × ${b}.`, answer, grade: "int" };
    },
  },
  letters: {
    levels: [1, 2, 3],
    gen(r, level) {
      const len = ({ 1: 30, 2: 70, 3: 150 } as const)[level];
      const s = Array.from({ length: len }, () => pickChar(r, "aeorstln")).join("");
      const target = pickChar(r, "eorst");
      const shown = level === 1 ? (s.match(/.{1,5}/g) ?? [s]).join(" ") : s;
      const answer = String([...s].filter((c) => c === target).length);
      return {
        zh: `下面这串字符里，字母 "${target}" 一共出现了多少次？\n${shown}`,
        en: `How many times does the letter "${target}" occur in the following string?\n${shown}`,
        answer,
        grade: "int",
      };
    },
  },
  listops: {
    levels: [1, 2, 3],
    gen(r, level) {
      const steps = ({ 1: 5, 2: 12, 3: 25 } as const)[level];
      let list = Array.from({ length: 6 }, () => randInt(r, 1, 99));
      const start = [...list];
      const ops: Array<{ zh: string; en: string }> = [];
      for (let i = 0; i < steps; i += 1) {
        const pool = list.length > 3
          ? ["append", "popfirst", "poplast", "swap", "reverse", "insert", "rotate"]
          : ["append", "insert", "reverse", "swap"];
        const kind = pick(r, pool);
        if (kind === "append") {
          const x = randInt(r, 1, 99);
          list.push(x);
          ops.push({ zh: `在末尾追加 ${x}`, en: `append ${x} at the end` });
        } else if (kind === "popfirst") {
          list.shift();
          ops.push({ zh: "删除第一个元素", en: "remove the first element" });
        } else if (kind === "poplast") {
          list.pop();
          ops.push({ zh: "删除最后一个元素", en: "remove the last element" });
        } else if (kind === "swap") {
          const i1 = randInt(r, 1, list.length);
          let i2 = randInt(r, 1, list.length);
          if (i2 === i1) i2 = (i1 % list.length) + 1;
          [list[i1 - 1], list[i2 - 1]] = [list[i2 - 1], list[i1 - 1]];
          ops.push({ zh: `交换第 ${i1} 个和第 ${i2} 个元素`, en: `swap the elements at positions ${i1} and ${i2}` });
        } else if (kind === "reverse") {
          list.reverse();
          ops.push({ zh: "把整个列表反转", en: "reverse the whole list" });
        } else if (kind === "insert") {
          const x = randInt(r, 1, 99);
          const p = randInt(r, 1, list.length + 1);
          list.splice(p - 1, 0, x);
          ops.push({ zh: `在第 ${p} 个位置插入 ${x}（原来该位置及之后的元素后移）`, en: `insert ${x} at position ${p} (shifting later elements right)` });
        } else {
          const k = randInt(r, 1, Math.max(1, list.length - 1));
          list = [...list.slice(k), ...list.slice(0, k)];
          ops.push({ zh: `整体向左循环移动 ${k} 位（前 ${k} 个元素移到末尾）`, en: `rotate left by ${k} (the first ${k} elements move to the end)` });
        }
      }
      return {
        zh: `列表初始为 [${start.join(", ")}]，位置从 1 开始计数。依次执行下列操作后，列表是什么？答案按 [a, b, c] 的格式写。\n${ops.map((o, i) => `${i + 1}. ${o.zh}`).join("\n")}`,
        en: `A list starts as [${start.join(", ")}]; positions are 1-based. After applying these operations in order, what is the list? Write it as [a, b, c].\n${ops.map((o, i) => `${i + 1}. ${o.en}`).join("\n")}`,
        answer: `[${list.join(", ")}]`,
        grade: "list",
      };
    },
  },
  modpow: {
    levels: [2],
    gen(r) {
      const a = randInt(r, 3, 47);
      const b = randInt(r, 25, 90);
      const m = pickItem(r, [97, 101, 103, 107, 109, 113, 127, 131, 137, 139, 149, 151, 157]);
      return {
        zh: `计算 ${a}^${b} mod ${m}（即 ${a} 的 ${b} 次方除以 ${m} 的余数）。`,
        en: `Compute ${a}^${b} mod ${m} (the remainder of ${a} to the power ${b} divided by ${m}).`,
        answer: modPow(a, b, m).toString(),
        grade: "int",
      };
    },
  },
  crt: {
    levels: [3],
    gen(r) {
      let mods: [number, number, number];
      do mods = [randInt(r, 7, 23), randInt(r, 7, 23), randInt(r, 7, 23)];
      while (gcd(mods[0], mods[1]) !== 1 || gcd(mods[0], mods[2]) !== 1 || gcd(mods[1], mods[2]) !== 1);
      const res = mods.map((m) => randInt(r, 1, m - 1));
      const max = mods[0] * mods[1] * mods[2];
      let n = 1;
      while (n <= max && !mods.every((m, i) => n % m === res[i])) n += 1;
      return {
        zh: `求最小的正整数 n，使 n 除以 ${mods[0]} 余 ${res[0]}、除以 ${mods[1]} 余 ${res[1]}、除以 ${mods[2]} 余 ${res[2]}。`,
        en: `Find the smallest positive integer n with n mod ${mods[0]} = ${res[0]}, n mod ${mods[1]} = ${res[1]} and n mod ${mods[2]} = ${res[2]}.`,
        answer: String(n),
        grade: "int",
      };
    },
  },
  code: {
    levels: [1, 2, 3],
    gen(r, level) {
      const n = ({ 1: 4, 2: 9, 3: 20 } as const)[level];
      const x0 = randInt(r, 2, 60);
      const y0 = randInt(r, 1, 30);
      const m = randInt(r, 500, 1999);
      const c = randInt(r, 11, 97);
      let x = x0;
      let y = y0;
      for (let i = 0; i < n; i += 1) {
        if (x % 3 === 0) x = Math.floor(x / 3) + y;
        else x = (x * 2 + i) % m;
        y = (y + x) % c;
      }
      const code = `x, y = ${x0}, ${y0}\nfor i in range(${n}):\n    if x % 3 == 0:\n        x = x // 3 + y\n    else:\n        x = (x * 2 + i) % ${m}\n    y = (y + x) % ${c}\nprint(x * 1000 + y)`;
      return {
        zh: `不运行代码，推算下面这段 Python 输出的数字。\n\`\`\`python\n${code}\n\`\`\``,
        en: `Without running it, work out the number this Python prints.\n\`\`\`python\n${code}\n\`\`\``,
        answer: String(x * 1000 + y),
        grade: "int",
      };
    },
  },
  knights: {
    levels: [2, 3],
    gen(r, level) {
      const n = level === 2 ? 3 : 5;
      const names = NAMES.slice(0, n);
      const solve = (stmts: Array<{ eval: (k: (i: number) => boolean) => boolean }>) => {
        const sols: number[] = [];
        for (let mask = 0; mask < 1 << n; mask += 1) {
          const knight = (i: number) => !!(mask & (1 << i));
          if (stmts.every((s, i) => s.eval(knight) === knight(i))) sols.push(mask);
        }
        return sols;
      };
      for (let attempt = 0; attempt < 2000; attempt += 1) {
        const stmts = names.map((_, speaker) => {
          const others = names.map((__, i) => i).filter((i) => i !== speaker);
          const a = pickItem(r, others);
          let b = pickItem(r, others);
          if (b === a) b = others.find((i) => i !== a) ?? a;
          switch (randInt(r, 0, 4)) {
            case 0: return { eval: (k: (i: number) => boolean) => k(a), zh: `${names[a]} 是骑士。`, en: `${names[a]} is a knight.` };
            case 1: return { eval: (k: (i: number) => boolean) => !k(a), zh: `${names[a]} 是无赖。`, en: `${names[a]} is a knave.` };
            case 2: return { eval: (k: (i: number) => boolean) => k(a) === k(b), zh: `${names[a]} 和 ${names[b]} 是同一类人。`, en: `${names[a]} and ${names[b]} are the same type.` };
            case 3: return { eval: (k: (i: number) => boolean) => !k(a) || !k(b), zh: `${names[a]} 和 ${names[b]} 之中至少有一个是无赖。`, en: `At least one of ${names[a]} and ${names[b]} is a knave.` };
            default: {
              const cnt = randInt(r, 1, n - 1);
              return { eval: (k: (i: number) => boolean) => names.filter((__, i) => k(i)).length === cnt, zh: `我们 ${n} 人中恰好有 ${cnt} 个骑士。`, en: `Exactly ${cnt} of the ${n} of us are knights.` };
            }
          }
        });
        const sols = solve(stmts);
        if (sols.length !== 1) continue;
        const knights = names.filter((__, i) => !!(sols[0] & (1 << i)));
        return {
          zh: `岛上每个人要么是骑士（只说真话），要么是无赖（只说假话）。有 ${n} 个人：${names.join("、")}。\n${stmts.map((s, i) => `${names[i]} 说："${s.zh}"`).join("\n")}\n谁是骑士？列出所有骑士的名字，用逗号分隔；如果没有骑士，写 none。`,
          en: `On an island everyone is a knight (always truthful) or a knave (always lies). There are ${n} people: ${names.join(", ")}.\n${stmts.map((s, i) => `${names[i]} says: "${s.en}"`).join("\n")}\nWho are the knights? List every knight's name separated by commas, or write none if there are none.`,
          answer: knights.length ? knights.join(", ") : "none",
          grade: "set",
        };
      }
      throw new Error("knights: no unique puzzle found");
    },
  },
  dates: {
    levels: [1, 2],
    gen(r, level) {
      const base = Date.UTC(2024, 0, 1) + randInt(r, 0, 1500) * DAY_MS;
      if (level === 1) {
        const target = base + randInt(r, 20, 220) * DAY_MS * (r() < 0.5 ? -1 : 1);
        const w = new Date(base).getUTCDay();
        const tw = new Date(target).getUTCDay();
        return {
          zh: `已知 ${isoDate(base)} 是${WEEKDAYS_ZH[w]}，那么 ${isoDate(target)} 是星期几？`,
          en: `Given that ${isoDate(base)} is a ${WEEKDAYS_EN[w]}, what day of the week is ${isoDate(target)}?`,
          answer: WEEKDAYS_EN[tw],
          grade: "weekday",
        };
      }
      const target = base + randInt(r, 700, 2600) * DAY_MS;
      return {
        zh: `${isoDate(target)} 比 ${isoDate(base)} 晚多少天？（即两个日期相减的天数，按公历，含闰年）`,
        en: `How many days after ${isoDate(base)} is ${isoDate(target)}? (The difference between the two dates in days; Gregorian calendar, leap years included.)`,
        answer: String(Math.round((target - base) / DAY_MS)),
        grade: "int",
      };
    },
  },
  inclusion: {
    levels: [2],
    gen(r) {
      const max = randInt(r, 2000, 9999);
      const [a, b, c] = shuffle(r, [3, 4, 5, 6, 7, 9, 11, 13]).slice(0, 3);
      let count = 0;
      for (let i = 1; i <= max; i += 1) if ((i % a === 0 || i % b === 0) && i % c !== 0) count += 1;
      return {
        zh: `在 1 到 ${max}（含）之间，能被 ${a} 或 ${b} 整除、但不能被 ${c} 整除的整数有多少个？`,
        en: `How many integers from 1 to ${max} inclusive are divisible by ${a} or ${b} but not by ${c}?`,
        answer: String(count),
        grade: "int",
      };
    },
  },
  sorting: {
    levels: [2, 3],
    gen(r, level) {
      if (level === 2) {
        const words = pseudoWords(r, 12);
        const k = randInt(r, 3, 10);
        const sorted = [...words].sort();
        return {
          zh: `把下面这些词按字母顺序（a→z）排序，排在第 ${k} 位的是哪个词？\n${words.join(" ")}`,
          en: `Sort these words alphabetically (a→z). Which word is in position ${k}?\n${words.join(" ")}`,
          answer: sorted[k - 1],
          grade: "exact",
        };
      }
      const words = pseudoWords(r, 20, { minSyl: 1, maxSyl: 5 });
      const k = randInt(r, 4, 17);
      const sorted = [...words].sort((x, y) => x.length - y.length || (x < y ? 1 : x > y ? -1 : 0));
      return {
        zh: `把下面这些词先按长度从短到长排序，长度相同的按字母倒序（z→a）排。排在第 ${k} 位的是哪个词？\n${words.join(" ")}`,
        en: `Sort these words by length, shortest first; words of equal length go in reverse alphabetical order (z→a). Which word is in position ${k}?\n${words.join(" ")}`,
        answer: sorted[k - 1],
        grade: "exact",
      };
    },
  },
  base: {
    levels: [2, 3],
    gen(r, level) {
      if (level === 2) {
        const n = randInt(r, 20_000, 999_999);
        return { zh: `把十进制数 ${n} 转换成七进制。`, en: `Convert the decimal number ${n} to base 7.`, answer: n.toString(7), grade: "exact" };
      }
      const n = randInt(r, 300_000, 2_900_000);
      const b12 = n.toString(12).toUpperCase();
      return {
        zh: `把十二进制数 ${b12}（A=10，B=11）转换成五进制。`,
        en: `Convert the base-12 number ${b12} (A = 10, B = 11) to base 5.`,
        answer: n.toString(5),
        grade: "exact",
      };
    },
  },
};

const QUICK: readonly (readonly [string, 1 | 2 | 3])[] = [
  ["mul", 2], ["mul", 3], ["letters", 3], ["listops", 3], ["modpow", 2], ["crt", 3],
  ["code", 3], ["knights", 3], ["inclusion", 2], ["sorting", 3], ["base", 3], ["dates", 2],
];
export const IQ_QUICK_TASK_COUNT = QUICK.length;

export function buildTasks(seed: number, level: IqLevel = "quick"): IqTask[] {
  const all = Object.entries(GENERATORS).flatMap(([kind, g]) => g.levels.map((l) => [kind, l] as const));
  const specs = level === "quick" ? QUICK : all;
  const copies = level === "full" ? 2 : 1;
  const tasks: IqTask[] = [];
  for (let copy = 0; copy < copies; copy += 1) {
    for (const [kind, lvl] of specs) {
      const id = `${kind}-L${lvl}${copies > 1 ? `-${copy + 1}` : ""}`;
      const generated = GENERATORS[kind].gen(mulberry32(hashSeed(seed, id)), lvl);
      tasks.push({ id, kind, level: lvl, ...generated });
    }
  }
  return tasks;
}

export function taskPrompt(task: IqTask, lang: IqLang = "en"): string {
  return (lang === "zh" ? task.zh : task.en) + TAIL[lang];
}

// Retained verbatim so generatorId() matches upstream ccfingerprint v2.11.0.
function buildHaystack(seed: number, tokens: number) {
  const r = mulberry32(hashSeed(seed, "haystack"));
  const code = () => `${pickChar(r, "BCDFGHJKLMNPQRSTVWXZ")}${pickChar(r, "BCDFGHJKLMNPQRSTVWXZ")}${randInt(r, 100, 999)}-${randInt(r, 1000, 9999)}`;
  const codes = { A: code(), B: code(), C: code() };
  const targetChars = Math.max(1500, tokens * CHARS_PER_TOKEN);
  const sentences: string[] = [];
  let chars = 0;
  for (let i = 1; chars < targetChars; i += 1) {
    const s = `Log ${i}: the ${pickItem(r, COLORS)} ${pickItem(r, ANIMALS)} in sector ${randInt(r, 1, 400)} recorded ${randInt(r, 10, 9999)} units at ${String(randInt(r, 0, 23)).padStart(2, "0")}:${String(randInt(r, 0, 59)).padStart(2, "0")}.`;
    sentences.push(s);
    chars += s.length + 1;
  }
  const needle = (k: "A" | "B" | "C") => `IMPORTANT: the access code for vault ${k} is ${codes[k]}.`;
  const at = (f: number) => Math.min(sentences.length, Math.max(1, Math.round(sentences.length * f)));
  for (const [k, f] of [["C", 0.97], ["B", 0.5], ["A", 0.03]] as const) sentences.splice(at(f), 0, needle(k));
  const text = sentences.join("\n");
  const question = "Above is a long log. Three lines in it give access codes for vaults A, B and C. Report all three codes exactly.\n\nEnd with a single line ANSWER: A=<code>, B=<code>, C=<code>";
  return { prompt: `${text}\n\n${question}`, codes };
}

const ANSWER_RE = /(?:^|\n)[*_#> \t]*(?:final\s+answer|answer|答案|最终答案)[*_]*[ \t]*[:：][ \t]*(.+)/gi;

export function extractAnswer(text: string): string {
  const raw = String(text ?? "").trim();
  const all = [...raw.matchAll(ANSWER_RE)];
  let ans = all.length ? all[all.length - 1][1] : raw.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  ans = ans.replace(/[*`$]/g, "");
  // Unwrap \boxed{...} including nested braces such as \boxed{\text{123}}.
  ans = ans.replace(/\\boxed\{((?:[^{}]|\{[^{}]*\})*)\}/g, "$1");
  ans = ans.replace(/\\text\{([^}]*)\}/g, "$1");
  return ans.trim().replace(/[。.]+$/, "");
}

const normInt = (s: string): string | null => {
  const raw = String(s).trim();
  const sep = /^-?\d{1,3}([,_'’])\d{3}(?:\1\d{3})*$/u.exec(raw);
  const cleaned = sep ? raw.replaceAll(sep[1], "") : raw;
  if (!/^-?\d+$/u.test(cleaned)) return null;
  const normalized = cleaned.replace(/^(-?)0+(?=\d)/, "$1");
  return normalized === "-0" ? "0" : normalized;
};

const normWord = (s: string): string => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

function weekdayIndex(s: string): number {
  const t = String(s).toLowerCase();
  if (/\b(?:not|isn't|isnt|never|except|instead)\b|不是/.test(t)) return -1;
  const enHits = WEEKDAYS_EN.map((w, i) => (new RegExp(`\\b${w.toLowerCase()}\\b`).test(t) ? i : -1)).filter((i) => i >= 0);
  const zhHits = [...t.matchAll(/(?:星期|周|礼拜)([日天一二三四五六])/g)]
    .map((m) => "日一二三四五六".indexOf(m[1] === "天" ? "日" : m[1]));
  const uniq = [...new Set([...enHits, ...zhHits])];
  return uniq.length === 1 ? uniq[0] : -1;
}

export function gradeAnswer(task: IqTask, text: string): boolean {
  const ans = extractAnswer(text);
  switch (task.grade) {
    case "int": {
      const got = normInt(ans);
      return got !== null && got === normInt(task.answer);
    }
    case "list": return (ans.match(/-?\d+/g) ?? []).join(",") === (task.answer.match(/-?\d+/g) ?? []).join(",");
    case "exact": return normWord(ans) === normWord(task.answer);
    case "set": {
      const want = task.answer === "none" ? [] : task.answer.split(/,\s*/);
      const low = ans.toLowerCase();
      const got: string[] = NAMES.filter((n) => new RegExp(`\\b${n.toLowerCase()}\\b`).test(low));
      if (!want.length) {
        if (/无法|无解|无赖|determined|statements/.test(low)) return false;
        if (/\bnone\s+of\b[\s\S]*\bknaves?\b/.test(low)) return false;
        if (/\bnone\s+of\s+(?:the\s+|them\b|(?:ann|ben|cyd|dee|eli|fay)(?:\s*(?:,|or|and|nor)\s*(?:ann|ben|cyd|dee|eli|fay))*)\s*(?:are|is)\s+(?:a\s+)?knights?\b/.test(low)) return true;
        if (/^\s*none\s+of\s+(?:ann|ben|cyd|dee|eli|fay)(?:\s*(?:,|or|and|nor)\s*(?:ann|ben|cyd|dee|eli|fay))*\s*$/.test(low)) return true;
        return !got.length && /\bnone\b|没有|无人|无骑士/.test(low);
      }
      return got.length === want.length && want.every((n) => got.includes(n));
    }
    case "weekday": {
      const got = weekdayIndex(ans);
      return got >= 0 && got === weekdayIndex(task.answer);
    }
  }
}

const GENERATOR_SEEDS = 16;
const withCommas = (s: string) => String(s).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const GRADE_SHAPES: readonly ((a: string) => string)[] = [
  (a) => `ANSWER: ${a}`,
  (a) => `Let me think step by step.\n\n**Final answer:** ${a}.`,
  (a) => `推理过程略。\n答案：${a}。`,
  (a) => `Some work\n${a}`,
  (a) => `ANSWER: \\boxed{${a}}`,
  (a) => `ANSWER: \`${String(a).toUpperCase()}\``,
  (a) => `ANSWER: ${withCommas(a)}`,
  (a) => `ANSWER: x${a}9`,
  (a) => `ANSWER: ${a}\nANSWER: none`,
  () => "",
];
const generatorIds = new Map<IqLevel, string>();

export function generatorId(level: IqLevel = "quick"): string {
  const cached = generatorIds.get(level);
  if (cached) return cached;
  const h = createHash("sha256");
  h.update(`ccfp-iq-generator\n${level}\n`);
  h.update(JSON.stringify(IQ_SYSTEM_PROMPT));
  for (let seed = 1; seed <= GENERATOR_SEEDS; seed += 1) {
    for (const t of buildTasks(seed, level)) {
      h.update(JSON.stringify([t.id, t.kind, t.level, t.grade, t.answer, taskPrompt(t, "zh"), taskPrompt(t, "en")]));
      h.update(GRADE_SHAPES.map((f) => (gradeAnswer(t, f(t.answer)) ? 1 : 0)).join(""));
      h.update("\n");
    }
  }
  const hay = buildHaystack(1, 2000);
  h.update(JSON.stringify([hay.prompt, hay.codes]));
  const id = `${IQ_VERSION}.${h.digest("hex").slice(0, 12)}`;
  generatorIds.set(level, id);
  return id;
}

const LIGHT = /((?<!ge)mini(?!max)|nano|lite|flash|haiku|hydrogen|helium|small|tiny|instant|\b\d{1,2}b\b)/i;
const FRONTIER = /(gpt-?(?:[5-9]|\d{2,})|\bo[134]\b|o[134]-|claude|opus|sonnet|fable|mythos|gemini-?(2\.5-pro|[3-9])|grok-?[4-9]|deepseek|qwen-?[3-9]|kimi-?k[2-9]|glm-?[4-9]|minimax-?m[3-9])/i;
const REASONING = /(gpt-?(?:[5-9]|\d{2,})(?!.*(chat|instant))|\bo[134]\b|o[134]-|thinking|reasoner|-r1\b|deepseek-r|gemini-?([3-9]|helium)(?!.*lite))/i;

export function modelClass(modelId: string) {
  const isLight = LIGHT.test(modelId);
  return {
    frontier: FRONTIER.test(modelId) && !isLight,
    reasoning: REASONING.test(modelId) && !isLight && !/(chat-latest|-chat\b|instant)/i.test(modelId),
  };
}

function median(values: readonly (number | undefined)[]): number | null {
  const sorted = values.filter((n): n is number => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const pct = (value: number) => `${Math.round(value * 100)}%`;

export function scoreIqRound(
  tasks: readonly IqTask[],
  results: readonly IqTaskResult[],
  modelId: string,
  options: { thinkingLevel?: string } = {},
): IqScoreSummary {
  const byLevel: Record<1 | 2 | 3, { n: number; pass: number }> = {
    1: { n: 0, pass: 0 },
    2: { n: 0, pass: 0 },
    3: { n: 0, pass: 0 },
  };
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  let got = 0;
  let max = 0;
  let errors = 0;
  const hardMetas: IqTaskMeta[] = [];
  const speedSamples: number[] = [];

  for (const res of results) {
    const task = taskMap.get(res.id);
    if (!task) continue;
    if (res.meta.error) {
      errors += 1;
      continue;
    }
    byLevel[task.level].n += 1;
    max += task.level;
    if (res.pass) {
      byLevel[task.level].pass += 1;
      got += task.level;
    }
    if (task.level >= 2) hardMetas.push(res.meta);
    if (res.meta.completionTokens !== undefined && res.meta.completionTokens >= 50 && res.meta.latencyMs !== undefined && res.meta.latencyMs > 0) {
      speedSamples.push(res.meta.completionTokens / (res.meta.latencyMs / 1000));
    }
  }

  const rate = (lvl: 1 | 2 | 3): number | null => (byLevel[lvl].n ? byLevel[lvl].pass / byLevel[lvl].n : null);
  const score = max ? Math.round((got / max) * 100) : null;
  const l1 = rate(1);
  const l2 = rate(2);
  const l3 = rate(3);
  const calls = results.length;
  const inconclusive = score === null || errors / Math.max(1, calls) > 0.3;

  const reasoningValues = hardMetas.map((m) => m.reasoningTokens).filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const reasoningReported = reasoningValues.length > 0;
  const reasoningMedian = reasoningValues.length ? Math.round(median(reasoningValues) ?? 0) : null;
  const reasoningZeroShare = reasoningValues.length
    ? reasoningValues.filter((n) => n === 0).length / reasoningValues.length
    : null;
  const medianCompletionRaw = median(hardMetas.map((m) => m.completionTokens));
  const medianCompletion = medianCompletionRaw === null ? null : Math.round(medianCompletionRaw);
  const tokensPerSecond = median(speedSamples);

  const thinkingOff = isThinkingOffEffort(options.thinkingLevel);
  const cls = modelClass(modelId);
  const flags: IqFlag[] = [];
  if (inconclusive) {
    flags.push({ kind: "errors", strong: false, message: `${errors}/${calls} tasks failed; inconclusive.` });
  } else {
    if (cls.frontier) {
      if (l1 !== null && l1 < 0.75) flags.push({ kind: "easy", strong: true, message: `Easy tasks ${pct(l1)}` });
      if (l3 !== null && l3 < 0.3) flags.push({ kind: "hard", strong: true, message: `Hard tasks ${pct(l3)}` });
      else if (l3 !== null && l3 < 0.6) flags.push({ kind: "hard", strong: false, message: `Hard tasks ${pct(l3)} (<60%)` });
    }
    // Pi maps omitted output_tokens_details.reasoning_tokens to 0; skip penalties when thinking is off
    // and avoid strong verdicts when task accuracy is already high.
    const lowHard = l3 !== null && l3 < 0.6;
    if (!thinkingOff && cls.reasoning && reasoningReported && reasoningZeroShare !== null && reasoningZeroShare >= 0.8) {
      flags.push({
        kind: "reasoning",
        strong: lowHard,
        note: !lowHard,
        message: lowHard
          ? `${pct(reasoningZeroShare)} hard tasks reported 0 reasoning tokens.`
          : l3 !== null && l3 >= 0.6
            ? `${pct(reasoningZeroShare)} hard tasks reported 0/unreported reasoning tokens despite >=60% hard pass rate.`
            : `${pct(reasoningZeroShare)} hard tasks reported 0/unreported reasoning tokens.`,
      });
    } else if (!thinkingOff && cls.reasoning && reasoningReported && reasoningMedian !== null && reasoningMedian < 64 && lowHard) {
      flags.push({ kind: "reasoning", strong: false, message: `Median reasoning tokens ${reasoningMedian} (<64).` });
    } else if (!thinkingOff && cls.reasoning && reasoningReported && reasoningValues.length < hardMetas.length && (score === null || score < 100)) {
      flags.push({ kind: "reasoning-mixed", strong: false, message: "Only some hard tasks reported reasoning tokens." });
    }
  }

  const strong = flags.some((f) => f.strong && f.kind !== "errors");
  const soft = flags.some((f) => !f.strong && !f.note && f.kind !== "errors");
  const verdict: IqVerdict = inconclusive ? "questionable" : strong ? "untrustworthy" : soft ? "questionable" : "trustworthy";

  return {
    score,
    l1,
    l2,
    l3,
    errors,
    calls,
    inconclusive,
    reasoningReported,
    reasoningMedian,
    reasoningZeroShare,
    medianCompletion,
    tokensPerSecond,
    verdict,
    flags,
  };
}

export type IqDriftSnapshot = {
  level: IqLevel;
  generatorId: string;
  score: number | null;
  reasoningMedian?: number | null;
  verdict: IqVerdict | "inconclusive" | "stopped" | "error";
};

export function detectIqDrift(prev: IqDriftSnapshot | undefined, cur: IqDriftSnapshot): IqDriftItem[] {
  if (!prev) return [];
  const out: IqDriftItem[] = [];
  if (
    prev.level === cur.level &&
    prev.generatorId === cur.generatorId &&
    prev.score !== null &&
    cur.score !== null &&
    prev.score - cur.score >= 15
  ) {
    out.push({
      kind: "iq-score",
      strong: prev.score - cur.score >= 25,
      message: `IQ score ${prev.score} -> ${cur.score}`,
    });
  }
  if (
    typeof prev.reasoningMedian === "number" &&
    prev.reasoningMedian >= 200 &&
    typeof cur.reasoningMedian === "number" &&
    cur.reasoningMedian / prev.reasoningMedian < 0.4
  ) {
    out.push({
      kind: "iq-reasoning",
      strong: true,
      message: `Reasoning tokens ${prev.reasoningMedian} -> ${cur.reasoningMedian}`,
    });
  }
  const rank: Record<string, number> = { trustworthy: 2, questionable: 1, untrustworthy: 0 };
  if (cur.verdict in rank && prev.verdict in rank && rank[cur.verdict] < rank[prev.verdict]) {
    out.push({
      kind: "iq-verdict",
      strong: true,
      message: `Verdict ${prev.verdict} -> ${cur.verdict}`,
    });
  }
  return out;
}
