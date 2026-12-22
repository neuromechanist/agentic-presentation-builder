/**
 * Math parsing, display-math segmentation, and LaTeX-to-Unicode helpers
 * for native PPTX export.
 */

const GREEK_MAP = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ϵ",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  omicron: "ο",
  pi: "π",
  varpi: "ϖ",
  rho: "ρ",
  varrho: "ϱ",
  sigma: "σ",
  varsigma: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "ϕ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
};

const OPERATOR_MAP = {
  cdot: "·",
  times: "×",
  div: "÷",
  pm: "±",
  mp: "∓",
  ast: "∗",
  star: "⋆",
  circ: "∘",
  bullet: "•",
  oplus: "⊕",
  otimes: "⊗",
  leq: "≤",
  le: "≤",
  geq: "≥",
  ge: "≥",
  neq: "≠",
  ne: "≠",
  approx: "≈",
  equiv: "≡",
  cong: "≅",
  sim: "∼",
  simeq: "≃",
  propto: "∝",
  ll: "≪",
  gg: "≫",
  infty: "∞",
  nabla: "∇",
  partial: "∂",
  sum: "∑",
  prod: "∏",
  coprod: "∐",
  int: "∫",
  iint: "∬",
  iiint: "∭",
  ["o" + "int"]: "∮",
  forall: "∀",
  exists: "∃",
  nexists: "∄",
  neg: "¬",
  lnot: "¬",
  land: "∧",
  wedge: "∧",
  lor: "∨",
  vee: "∨",
  in: "∈",
  notin: "∉",
  ni: "∋",
  subset: "⊂",
  subseteq: "⊆",
  supset: "⊃",
  supseteq: "⊇",
  cup: "∪",
  cap: "∩",
  setminus: "∖",
  emptyset: "∅",
  varnothing: "∅",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  leftrightarrow: "↔",
  Rightarrow: "⇒",
  Leftarrow: "⇐",
  Leftrightarrow: "⇔",
  implies: "⇒",
  iff: "⇔",
  mapsto: "↦",
  uparrow: "↑",
  downarrow: "↓",
  ldots: "…",
  dots: "…",
  cdots: "⋯",
  vdots: "⋮",
  ddots: "⋱",
  degree: "°",
  angle: "∠",
  perp: "⊥",
  parallel: "∥",
  prime: "′",
  hbar: "ℏ",
  ell: "ℓ",
  Re: "ℜ",
  Im: "ℑ",
  aleph: "ℵ",
  wp: "℘",
  langle: "⟨",
  rangle: "⟩",
  lfloor: "⌊",
  rfloor: "⌋",
  lceil: "⌈",
  rceil: "⌉",
  mid: "∣",
  therefore: "∴",
  because: "∵",
};

const BLACKBOARD_MAP = {
  C: "ℂ",
  H: "ℍ",
  N: "ℕ",
  P: "ℙ",
  Q: "ℚ",
  R: "ℝ",
  Z: "ℤ",
};

const SUPERSCRIPT_MAP = {
  0: "⁰",
  1: "¹",
  2: "²",
  3: "³",
  4: "⁴",
  5: "⁵",
  6: "⁶",
  7: "⁷",
  8: "⁸",
  9: "⁹",
  "+": "⁺",
  "-": "⁻",
  "=": "⁼",
  "(": "⁽",
  ")": "⁾",
  n: "ⁿ",
  i: "ⁱ",
  a: "ᵃ",
  b: "ᵇ",
  c: "ᶜ",
  d: "ᵈ",
  e: "ᵉ",
  f: "ᶠ",
  g: "ᵍ",
  h: "ʰ",
  j: "ʲ",
  k: "ᵏ",
  l: "ˡ",
  m: "ᵐ",
  o: "ᵒ",
  p: "ᵖ",
  r: "ʳ",
  s: "ˢ",
  t: "ᵗ",
  u: "ᵘ",
  v: "ᵛ",
  w: "ʷ",
  x: "ˣ",
  y: "ʸ",
  z: "ᶻ",
  T: "ᵀ",
};

const SUBSCRIPT_MAP = {
  0: "₀",
  1: "₁",
  2: "₂",
  3: "₃",
  4: "₄",
  5: "₅",
  6: "₆",
  7: "₇",
  8: "₈",
  9: "₉",
  "+": "₊",
  "-": "₋",
  "=": "₌",
  "(": "₍",
  ")": "₎",
  a: "ₐ",
  e: "ₑ",
  h: "ₕ",
  i: "ᵢ",
  j: "ⱼ",
  k: "ₖ",
  l: "ₗ",
  m: "ₘ",
  n: "ₙ",
  o: "ₒ",
  p: "ₚ",
  r: "ᵣ",
  s: "ₛ",
  t: "ₜ",
  u: "ᵤ",
  v: "ᵥ",
  x: "ₓ",
};

const COMBINING_ACCENTS = {
  vec: "\u20D7",
  hat: "\u0302",
  widehat: "\u0302",
  bar: "\u0304",
  overline: "\u0304",
  tilde: "\u0303",
  widetilde: "\u0303",
  dot: "\u0307",
  ddot: "\u0308",
};

const LITERAL_TEXT_COMMANDS = new Set(["text", "textrm", "textbf", "textit"]);

const MATH_WRAPPER_COMMANDS = new Set([
  "mathrm",
  "mathbf",
  "mathit",
  "mathsf",
  "mathtt",
  "mathcal",
  "mathfrak",
  "boldsymbol",
  "bm",
  "operatorname",
]);

const TWO_ARG_COMMANDS = new Set([
  "frac",
  "dfrac",
  "tfrac",
  "binom",
  "dbinom",
  "tbinom",
]);

const ENV_DELIMITERS = {
  pmatrix: ["(", ")"],
  bmatrix: ["[", "]"],
  Bmatrix: ["{", "}"],
  vmatrix: ["|", "|"],
  Vmatrix: ["‖", "‖"],
  cases: ["{ ", ""],
};

const FUNCTION_COMMANDS = new Set([
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "arcsin",
  "arccos",
  "arctan",
  "sinh",
  "cosh",
  "tanh",
  "log",
  "ln",
  "lg",
  "exp",
  "lim",
  "limsup",
  "liminf",
  "max",
  "min",
  "sup",
  "inf",
  "arg",
  "det",
  "dim",
  "gcd",
  "h" + "om",
  "ker",
  "deg",
  "Pr",
]);

const SIZING_COMMANDS = new Set([
  "left",
  "right",
  "big",
  "Big",
  "bigg",
  "Bigg",
  "bigl",
  "bigr",
  "Bigl",
  "Bigr",
  "biggl",
  "biggr",
  "Biggl",
  "Biggr",
  "displaystyle",
  "textstyle",
  "scriptstyle",
]);

/**
 * Check whether markdown/text contains inline or display LaTeX math
 * outside of fenced code blocks and inline code spans.
 */
export function containsMath(text) {
  if (!text || typeof text !== "string") return false;
  const displaySegments = splitTextAndDisplayMath(text);
  if (displaySegments.some((seg) => seg.kind === "display-math")) {
    return true;
  }
  const { tokens } = protectInlineMath(text);
  return tokens.length > 0;
}

/**
 * Split markdown into ordered segments of prose text and display math
 * (`$$...$$` or `\[...\]`), ignoring fenced code blocks and inline code.
 *
 * @param {string} markdown
 * @returns {Array<{ kind: "text" | "display-math", content: string }>}
 */
export function splitTextAndDisplayMath(markdown) {
  if (!markdown || typeof markdown !== "string") return [];

  const segments = [];
  let textStart = 0;
  let i = 0;
  const len = markdown.length;

  const pushText = (rawText, trimBlockquoteLead = false) => {
    let chunk = rawText;
    if (trimBlockquoteLead) {
      // If display math appeared on a blockquoted line (`> $$...$$`), remove
      // the trailing bare `> ` prefix left on that line plus any empty `>` line.
      chunk = chunk
        .replace(/(?:\r?\n[ \t]*>[ \t]*)+$/, "")
        .replace(/^[ \t]*>[ \t]*$/, "");
    }
    if (chunk.trim()) {
      segments.push({ kind: "text", content: chunk.trim() });
    }
  };

  while (i < len) {
    // Skip fenced code blocks (``` or ~~~) at line starts
    const fenceEnd = matchCodeFence(markdown, i);
    if (fenceEnd > i) {
      i = fenceEnd;
      continue;
    }

    // Skip inline code spans (`...`)
    if (markdown[i] === "`") {
      const codeEnd = matchInlineCode(markdown, i);
      if (codeEnd > i) {
        i = codeEnd;
        continue;
      }
    }

    // Check for $$...$$ (not escaped \$)
    if (
      markdown[i] === "$" &&
      markdown[i + 1] === "$" &&
      !isEscaped(markdown, i)
    ) {
      const closeIdx = findClosingDisplayDelimiter(markdown, i + 2, "$$");
      if (closeIdx !== -1) {
        const innerRaw = markdown.slice(i + 2, closeIdx);
        if (innerRaw.trim()) {
          const linePrefix = getLinePrefix(markdown, i);
          const inBlockquote = /^[ \t]*>[ \t]*$/.test(linePrefix);
          pushText(markdown.slice(textStart, i), inBlockquote);
          const cleanedMath = inBlockquote
            ? innerRaw.replace(/^[ \t]*>[ \t]?/gm, "").trim()
            : innerRaw.trim();
          segments.push({ kind: "display-math", content: cleanedMath });
          i = closeIdx + 2;
          textStart = i;
          continue;
        }
      }
    }

    // Check for \[...\]
    if (
      markdown[i] === "\\" &&
      markdown[i + 1] === "[" &&
      !isEscaped(markdown, i)
    ) {
      const closeIdx = findClosingDisplayDelimiter(markdown, i + 2, "\\]");
      if (closeIdx !== -1) {
        const innerRaw = markdown.slice(i + 2, closeIdx);
        if (innerRaw.trim()) {
          const linePrefix = getLinePrefix(markdown, i);
          const inBlockquote = /^[ \t]*>[ \t]*$/.test(linePrefix);
          pushText(markdown.slice(textStart, i), inBlockquote);
          const cleanedMath = inBlockquote
            ? innerRaw.replace(/^[ \t]*>[ \t]?/gm, "").trim()
            : innerRaw.trim();
          segments.push({ kind: "display-math", content: cleanedMath });
          i = closeIdx + 2;
          textStart = i;
          continue;
        }
      }
    }

    i += 1;
  }

  if (textStart < len) {
    pushText(markdown.slice(textStart), false);
  }

  return segments;
}

/**
 * Replace inline math (`$...$`, `\(...\)`) and any leftover display math
 * outside code blocks/spans with collision-free placeholder tokens so
 * markdown parsers (`marked`) never mangle LaTeX underscores, asterisks,
 * or backslashes.
 *
 * @param {string} markdown
 * @returns {{ text: string, tokens: Array<{ latex: string, display: boolean }>, prefix: string, suffix: string }}
 */
export function protectInlineMath(markdown) {
  if (!markdown || typeof markdown !== "string") {
    return { text: "", tokens: [], prefix: "PPTXMATH", suffix: "END" };
  }

  let prefix = "PPTXMATHTOK";
  const suffix = "ENDTOK";
  while (markdown.includes(prefix)) {
    prefix += "X";
  }

  const tokens = [];
  let out = "";
  let i = 0;
  const len = markdown.length;

  while (i < len) {
    const fenceEnd = matchCodeFence(markdown, i);
    if (fenceEnd > i) {
      out += markdown.slice(i, fenceEnd);
      i = fenceEnd;
      continue;
    }

    if (markdown[i] === "`") {
      const codeEnd = matchInlineCode(markdown, i);
      if (codeEnd > i) {
        out += markdown.slice(i, codeEnd);
        i = codeEnd;
        continue;
      }
    }

    // Leftover $$...$$ (e.g. inside bullets or callouts)
    if (
      markdown[i] === "$" &&
      markdown[i + 1] === "$" &&
      !isEscaped(markdown, i)
    ) {
      const closeIdx = findClosingDisplayDelimiter(markdown, i + 2, "$$");
      if (closeIdx !== -1 && markdown.slice(i + 2, closeIdx).trim()) {
        const idx = tokens.length;
        tokens.push({
          latex: markdown.slice(i + 2, closeIdx).trim(),
          display: true,
          raw: markdown.slice(i, closeIdx + 2),
        });
        out += `${prefix}${idx}${suffix}`;
        i = closeIdx + 2;
        continue;
      }
    }

    // Leftover \[...\]
    if (
      markdown[i] === "\\" &&
      markdown[i + 1] === "[" &&
      !isEscaped(markdown, i)
    ) {
      const closeIdx = findClosingDisplayDelimiter(markdown, i + 2, "\\]");
      if (closeIdx !== -1 && markdown.slice(i + 2, closeIdx).trim()) {
        const idx = tokens.length;
        tokens.push({
          latex: markdown.slice(i + 2, closeIdx).trim(),
          display: true,
          raw: markdown.slice(i, closeIdx + 2),
        });
        out += `${prefix}${idx}${suffix}`;
        i = closeIdx + 2;
        continue;
      }
    }

    // Inline \(...\)
    if (
      markdown[i] === "\\" &&
      markdown[i + 1] === "(" &&
      !isEscaped(markdown, i)
    ) {
      const closeIdx = findClosingInlineParen(markdown, i + 2);
      if (closeIdx !== -1 && markdown.slice(i + 2, closeIdx).trim()) {
        const idx = tokens.length;
        tokens.push({
          latex: markdown.slice(i + 2, closeIdx).trim(),
          display: false,
          raw: markdown.slice(i, closeIdx + 2),
        });
        out += `${prefix}${idx}${suffix}`;
        i = closeIdx + 2;
        continue;
      }
    }

    // Inline $...$
    if (
      markdown[i] === "$" &&
      markdown[i + 1] !== "$" &&
      !isEscaped(markdown, i)
    ) {
      const closeIdx = findClosingInlineDollar(markdown, i + 1);
      if (closeIdx !== -1) {
        const inner = markdown.slice(i + 1, closeIdx);
        const idx = tokens.length;
        tokens.push({
          latex: inner,
          display: false,
          raw: markdown.slice(i, closeIdx + 1),
        });
        out += `${prefix}${idx}${suffix}`;
        i = closeIdx + 1;
        continue;
      }
    }

    out += markdown[i];
    i += 1;
  }

  return { text: out, tokens, prefix, suffix };
}

/**
 * Convert a LaTeX math expression into clean, editable Unicode text.
 *
 * @param {string} latex
 * @returns {string}
 */
export function latexToUnicode(latex) {
  if (!latex || typeof latex !== "string") return "";
  const trimmed = latex.trim();
  if (!trimmed) return "";

  const rendered = convertSequence(trimmed);
  return rendered
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/ ([),.;:!?])/g, "$1")
    .replace(/([(]) /g, "$1")
    .trim();
}

function convertSequence(input) {
  let out = "";
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    // Grouping braces: unwrap recursively
    if (ch === "{") {
      const group = readBracedGroup(input, i);
      out += convertSequence(group.content);
      i = group.nextIndex;
      continue;
    }

    if (ch === "}") {
      i += 1;
      continue;
    }

    // Superscript
    if (ch === "^") {
      const arg = readArgument(input, i + 1);
      const converted = convertSequence(arg.content).trim();
      out += formatSuperscript(converted);
      i = arg.nextIndex;
      continue;
    }

    // Subscript
    if (ch === "_") {
      const arg = readArgument(input, i + 1);
      const converted = convertSequence(arg.content).trim();
      out += formatSubscript(converted);
      i = arg.nextIndex;
      continue;
    }

    // Backslash commands
    if (ch === "\\") {
      if (i + 1 >= len) {
        i += 1;
        continue;
      }

      const next = input[i + 1];

      // Line break \\
      if (next === "\\") {
        out += "\n";
        i += 2;
        continue;
      }

      // Spacing commands
      if (next === "," || next === ";" || next === ":" || next === " ") {
        out += " ";
        i += 2;
        continue;
      }
      if (next === "!") {
        i += 2;
        continue;
      }

      // Escaped literal characters
      if ("{}$%&_#".includes(next)) {
        out += next;
        i += 2;
        continue;
      }

      // Named control sequence \cmd
      if (/[a-zA-Z]/.test(next)) {
        let end = i + 1;
        while (end < len && /[a-zA-Z]/.test(input[end])) {
          end += 1;
        }
        const cmd = input.slice(i + 1, end);
        i = end;

        if (cmd === "quad" || cmd === "qquad") {
          out += " ";
          continue;
        }

        if (SIZING_COMMANDS.has(cmd)) {
          continue;
        }

        if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
          const numArg = readArgument(input, i);
          const denArg = readArgument(input, numArg.nextIndex);
          const num = convertSequence(numArg.content).trim();
          const den = convertSequence(denArg.content).trim();
          out += formatFraction(num, den);
          i = denArg.nextIndex;
          continue;
        }

        if (cmd === "binom" || cmd === "dbinom" || cmd === "tbinom") {
          const nArg = readArgument(input, i);
          const kArg = readArgument(input, nArg.nextIndex);
          const n = convertSequence(nArg.content).trim();
          const k = convertSequence(kArg.content).trim();
          out += `C(${n}, ${k})`;
          i = kArg.nextIndex;
          continue;
        }

        if (cmd === "begin" || cmd === "end") {
          const envArg = readArgument(input, i);
          const envName = envArg.content.trim();
          i = envArg.nextIndex;
          if (cmd === "begin" && envName === "array") {
            const specCursor = skipSpaces(input, i);
            if (input[specCursor] === "{") {
              const spec = readBracedGroup(input, specCursor);
              i = spec.nextIndex;
            }
          }
          const delims = ENV_DELIMITERS[envName];
          if (delims) {
            out += cmd === "begin" ? delims[0] : delims[1];
          }
          continue;
        }

        if (cmd === "sqrt") {
          let root = "";
          let cursor = skipSpaces(input, i);
          if (input[cursor] === "[") {
            const closeBracket = input.indexOf("]", cursor + 1);
            if (closeBracket !== -1) {
              root = formatSuperscript(
                convertSequence(input.slice(cursor + 1, closeBracket)).trim(),
              );
              cursor = closeBracket + 1;
            }
          }
          const bodyArg = readArgument(input, cursor);
          const body = convertSequence(bodyArg.content).trim();
          const wrapped = isSimpleToken(body) ? body : `(${body})`;
          out += `${root}√${wrapped}`;
          i = bodyArg.nextIndex;
          continue;
        }

        if (cmd === "mathbb") {
          const arg = readArgument(input, i);
          const raw = arg.content.trim();
          out += raw
            .split("")
            .map((c) => BLACKBOARD_MAP[c] || c)
            .join("");
          i = arg.nextIndex;
          continue;
        }

        if (COMBINING_ACCENTS[cmd]) {
          const arg = readArgument(input, i);
          const body = convertSequence(arg.content).trim();
          out += body ? `${body}${COMBINING_ACCENTS[cmd]}` : "";
          i = arg.nextIndex;
          continue;
        }

        if (LITERAL_TEXT_COMMANDS.has(cmd)) {
          const arg = readArgument(input, i);
          out += arg.content.replace(/\\([{}$%&_#])/g, "$1");
          i = arg.nextIndex;
          continue;
        }

        if (MATH_WRAPPER_COMMANDS.has(cmd)) {
          let cursor = i;
          if (cmd === "operatorname") {
            const starPos = skipSpaces(input, cursor);
            if (input[starPos] === "*") {
              cursor = starPos + 1;
            }
          }
          const arg = readArgument(input, cursor);
          out += convertSequence(arg.content);
          i = arg.nextIndex;
          continue;
        }

        if (GREEK_MAP[cmd]) {
          out += GREEK_MAP[cmd];
          continue;
        }

        if (OPERATOR_MAP[cmd]) {
          out += OPERATOR_MAP[cmd];
          continue;
        }

        if (FUNCTION_COMMANDS.has(cmd)) {
          out += cmd;
          continue;
        }

        // Unknown command: drop backslash and keep readable command name
        out += cmd;
        continue;
      }

      // Any other escaped punctuation
      out += next;
      i += 2;
      continue;
    }

    // Alignment tab & in matrices / aligned environments
    if (ch === "&") {
      out += " ";
      i += 1;
      continue;
    }

    // Tilde non-breaking space in LaTeX
    if (ch === "~") {
      out += " ";
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function formatFraction(num, den) {
  if (!num && !den) return "";
  const formattedNum = needsFractionParens(num) ? `(${num})` : num;
  const formattedDen = needsFractionParens(den) ? `(${den})` : den;
  return `${formattedNum}/${formattedDen}`;
}

function needsFractionParens(expr) {
  if (!expr) return false;
  if (expr.startsWith("(") && expr.endsWith(")") && isBalancedParens(expr)) {
    return false;
  }
  // Check top-level binary operators or whitespace outside parentheses
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const c = expr[i];
    if (c === "(") depth += 1;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[+\-=/\s]/.test(c)) {
      return true;
    }
  }
  return false;
}

function isBalancedParens(str) {
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === "(") depth += 1;
    else if (str[i] === ")") depth -= 1;
    if (depth === 0 && i < str.length - 1) return false;
  }
  return depth === 0;
}

function isSimpleToken(str) {
  return str.length <= 1 || /^[a-zA-Z0-9α-ωΑ-Ω₀-₉⁰-⁹]+$/.test(str);
}

function formatSuperscript(text) {
  if (!text) return "";
  const chars = Array.from(text);
  if (chars.every((c) => SUPERSCRIPT_MAP[c])) {
    return chars.map((c) => SUPERSCRIPT_MAP[c]).join("");
  }
  return chars.length === 1 ? `^${text}` : `^(${text})`;
}

function formatSubscript(text) {
  if (!text) return "";
  const chars = Array.from(text);
  if (chars.every((c) => SUBSCRIPT_MAP[c])) {
    return chars.map((c) => SUBSCRIPT_MAP[c]).join("");
  }
  return chars.length === 1 ? `_${text}` : `_(${text})`;
}

function skipSpaces(str, idx) {
  let i = idx;
  while (i < str.length && /\s/.test(str[i])) i += 1;
  return i;
}

function readBracedGroup(str, startIdx) {
  if (str[startIdx] !== "{") {
    return { content: "", nextIndex: startIdx };
  }
  let depth = 0;
  let i = startIdx;
  while (i < str.length) {
    if (str[i] === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (str[i] === "{") depth += 1;
    else if (str[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          content: str.slice(startIdx + 1, i),
          nextIndex: i + 1,
        };
      }
    }
    i += 1;
  }
  return { content: str.slice(startIdx + 1), nextIndex: str.length };
}

function readArgument(str, startIdx) {
  const i = skipSpaces(str, startIdx);
  if (i >= str.length) {
    return { content: "", nextIndex: i };
  }
  if (str[i] === "{") {
    return readBracedGroup(str, i);
  }
  if (str[i] === "\\" && i + 1 < str.length && /[a-zA-Z]/.test(str[i + 1])) {
    let end = i + 1;
    while (end < str.length && /[a-zA-Z]/.test(str[end])) end += 1;
    const cmd = str.slice(i + 1, end);

    if (TWO_ARG_COMMANDS.has(cmd)) {
      const arg1 = readArgument(str, end);
      const arg2 = readArgument(str, arg1.nextIndex);
      return { content: str.slice(i, arg2.nextIndex), nextIndex: arg2.nextIndex };
    }

    if (cmd === "sqrt") {
      let cursor = skipSpaces(str, end);
      if (str[cursor] === "[") {
        const closeBracket = str.indexOf("]", cursor + 1);
        if (closeBracket !== -1) {
          cursor = closeBracket + 1;
        }
      }
      const arg1 = readArgument(str, cursor);
      return { content: str.slice(i, arg1.nextIndex), nextIndex: arg1.nextIndex };
    }

    if (
      COMBINING_ACCENTS[cmd] ||
      cmd === "mathbb" ||
      LITERAL_TEXT_COMMANDS.has(cmd) ||
      MATH_WRAPPER_COMMANDS.has(cmd)
    ) {
      let cursor = end;
      if (cmd === "operatorname") {
        const starPos = skipSpaces(str, cursor);
        if (str[starPos] === "*") {
          cursor = starPos + 1;
        }
      }
      const arg1 = readArgument(str, cursor);
      return { content: str.slice(i, arg1.nextIndex), nextIndex: arg1.nextIndex };
    }

    return { content: str.slice(i, end), nextIndex: end };
  }
  return { content: str[i], nextIndex: i + 1 };
}

function isEscaped(str, index) {
  let backslashes = 0;
  let i = index - 1;
  while (i >= 0 && str[i] === "\\") {
    backslashes += 1;
    i -= 1;
  }
  return backslashes % 2 === 1;
}

function getLinePrefix(str, index) {
  const lineStart = str.lastIndexOf("\n", index - 1);
  return str.slice(lineStart === -1 ? 0 : lineStart + 1, index);
}

function matchCodeFence(str, index) {
  if (index > 0 && str[index - 1] !== "\n") return index;
  const lineEnd = str.indexOf("\n", index);
  const firstLine = str.slice(index, lineEnd === -1 ? str.length : lineEnd);
  const openMatch = firstLine.match(/^[ \t]*(`{3,}|~{3,})/);
  if (!openMatch) return index;

  const fenceChar = openMatch[1][0];
  const fenceLen = openMatch[1].length;
  const closeRegex = new RegExp(
    `^[ \\t]*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}[ \\t]*$`,
  );

  let pos = lineEnd === -1 ? str.length : lineEnd + 1;
  while (pos < str.length) {
    const nextNl = str.indexOf("\n", pos);
    const line = str.slice(pos, nextNl === -1 ? str.length : nextNl);
    if (closeRegex.test(line)) {
      return nextNl === -1 ? str.length : nextNl + 1;
    }
    if (nextNl === -1) return str.length;
    pos = nextNl + 1;
  }
  return str.length;
}

function matchInlineCode(str, index) {
  let ticks = 0;
  while (index + ticks < str.length && str[index + ticks] === "`") {
    ticks += 1;
  }
  const delimiter = "`".repeat(ticks);
  let search = index + ticks;
  while (search < str.length) {
    const found = str.indexOf(delimiter, search);
    if (found === -1) return index;
    // Ensure exact backtick run length
    const before = found > 0 && str[found - 1] === "`";
    const after =
      found + ticks < str.length && str[found + ticks] === "`";
    if (!before && !after) {
      return found + ticks;
    }
    search = found + ticks;
  }
  return index;
}

function findClosingDisplayDelimiter(str, startIdx, closing) {
  let i = startIdx;
  while (i < str.length) {
    const idx = str.indexOf(closing, i);
    if (idx === -1) return -1;
    if (!isEscaped(str, idx)) return idx;
    i = idx + closing.length;
  }
  return -1;
}

function findClosingInlineParen(str, startIdx) {
  let i = startIdx;
  while (i < str.length) {
    const idx = str.indexOf("\\)", i);
    if (idx === -1) return -1;
    if (!isEscaped(str, idx)) return idx;
    i = idx + 2;
  }
  return -1;
}

function findClosingInlineDollar(str, startIdx) {
  if (startIdx >= str.length) return -1;
  // Pandoc/KaTeX rule: opening `$` cannot be followed by whitespace
  if (/\s/.test(str[startIdx])) return -1;

  let i = startIdx;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\n" && str[i + 1] === "\n") return -1;
    if (ch === "$" && !isEscaped(str, i)) {
      // Closing `$` cannot be preceded by whitespace or followed by a digit (currency)
      if (i === startIdx) return -1;
      if (/\s/.test(str[i - 1])) return -1;
      if (str[i + 1] === "$") return -1;
      if (i + 1 < str.length && /\d/.test(str[i + 1])) return -1;
      return i;
    }
    i += 1;
  }
  return -1;
}
