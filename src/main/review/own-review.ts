/** Whether a builder has just started a reviewer of its own. Then the app's reviews of that job would be paid for twice. */
import type { TranscriptItem } from '../../shared/types';

const PROGRAM = /(?:^|[\\/])(claude|pi|codex|agy)(?:\.(?:cmd|exe|ps1|js))?$/i;
const BEFORE = /^(?:[A-Za-z_]\w*=\S*|&|npx(?:\.cmd)?|bunx|exec|nohup|time|command|env|--yes|-y|timeout|\d+[smh]?|start|\$\w+\s*=)$/;

/** The commands in a line of shell, each without what is only text in it. */
function commands(line: string): string[][] {
  const bare = line
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, '$3')
    .replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, '""')
    // What another shell is told to run is a command as well.
    .replace(/(\s-(?:l?c|Command)\s+)(['"])([\s\S]*?)\2/gi, '$1; $3 ;')
    .replace(/(['"])((?:\\.|(?!\1)[\s\S])*)\1/g, (_all, _quote, text: string) => PROGRAM.exec(text)?.[1] ?? '""');
  return bare.split(/&&|\|\||[;|\n(){}`]/).map((part) => part.trim().split(/\s+/).filter(Boolean));
}

function runsReviewer(line: string): boolean {
  return commands(line).some((words) => {
    const at = words.findIndex((word) => !BEFORE.test(word));
    const program = PROGRAM.exec(words[at] ?? '')?.[1]?.toLowerCase();
    const rest = words.slice(at + 1);
    if (!program || rest.some((word) => /^(?:--version|-v|--help|-h)$/.test(word))) return false;
    return program === 'codex' ? rest.some((word) => /^(?:exec|e|review)$/.test(word)) : rest.some((word) => /^(?:-p|--print|--prompt)(?:=|$)/.test(word));
  });
}

const says = (value: unknown): string => typeof value === 'string' ? value : '';
const KIND = /review/i;
const LABEL = /^\W*(?:re-?)?(?:independent |adversarial |final |standards |spec )*(?:code )?(?:re)?review(?:s|er|ing)?\b(?! (?:panel|card|page|button|dialog|setting|service|store))|\breviewer\b|\bcode[- ]review\b/i;
const ORDER = /^\W*(?:you are (?:an? |the )?(?:[\w-]+ ){0,4}reviewer|(?:please )?review (?:the|this|commit|branch|diff|pr|pull|my|all|these|changes?)\b)/i;

/** By the names Claude Code and Pi give these tools. */
export function startsReviewer({ name, input }: Pick<Extract<TranscriptItem, { kind: 'tool' }>, 'name' | 'input'>): boolean {
  const { command, subagent_type, type, description, prompt, skill } = (input ?? {}) as Record<string, unknown>;
  if (/^(?:bash|powershell)$/i.test(name)) return runsReviewer(says(command));
  if (/^(?:task|agent|subagent)$/i.test(name)) return KIND.test(says(subagent_type) || says(type)) || LABEL.test(says(description)) || ORDER.test(says(prompt));
  return name === 'Skill' && /(?:^|:)(?:v|code-|security-)?review$/.test(says(skill));
}
