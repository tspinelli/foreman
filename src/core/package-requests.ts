import type { Task } from './types.ts';

// "package" or "library" must end its phrase, so "package size column" is not a dependency.
const packageWord = String.raw`(?:packages?|librar(?:y|ies))(?=\s*(?:$|[\n.,;:!?)]|(?:to|from|in|for|with|and|or|as|at|on|by|via|so|that|which|because|since|before|after|if|when|only|versions?)\b))`;
const namedPackage = new RegExp(String.raw`\b(?:updat(?:e[ds]?|ing)|mov(?:e[ds]?|ing)|add(?:ed|ing|s)?|remov(?:e[ds]?|ing)|replac(?:e[ds]?|ing))\s(?:[^.!?\n]*\s)?(?!(?:an?|the|this|that|these|those|each|every|any|another|new|per|of|by|in|on|for|to|from|with|and|or)\s)[@\w/.-]+\s+${packageWord}`, 'i');
const upgradedPackage = new RegExp(String.raw`\b(?:(?:upgrad(?:e[ds]?|ing)|bump(?:ed|ing|s)?|downgrad(?:e[ds]?|ing)|pin(?:ned|ning|s)?|install(?:ed|ing|s)?)\b[^.!?\n]*|updat(?:e|ing)\s+(?=packages))\b${packageWord}`, 'i');

export function dependencyRequest(text: string) {
  return /\b(?:package\.json|Podfile(?:\.lock)?|Gemfile(?:\.lock)?|requirements(?:[-\w]+)?\.txt|Cargo\.toml|pyproject\.toml)\b/i.test(text) ||
    /\b(?:upgrad(?:e[ds]?|ing)|updat(?:e[ds]?|ing)|bump(?:ed|ing|s)?|mov(?:e[ds]?|ing)|downgrad(?:e[ds]?|ing)|pin(?:ned|ning|s)?|add(?:ed|ing|s)?|remov(?:e[ds]?|ing)|install(?:ed|ing|s)?|replac(?:e[ds]?|ing))\b[^.!?\n]*\b(?:dependency|dependencies|npm|CocoaPods|PyPI)\b/i.test(text) ||
    namedPackage.test(text) || upgradedPackage.test(text) ||
    /\b(?:upgrade|update|bump|move|downgrade|pin)\s+(?:React(?: Native)?|Node(?:\.js)?|TypeScript|sqlite3)\b/i.test(text) ||
    /\b(?:upgrade|update|bump|move|downgrade|pin)\s+(?:the\s+)?[\w@/.-]+\s+version\b/i.test(text) ||
    /\b(?:upgrade|bump|downgrade|pin)\s+[@\w/.-]+\s+(?:to\s+)?v?\d+\.\d+\b/i.test(text) ||
    /\b(?:upgrade|update|bump|move|downgrade|pin)\s+(?:the\s+)?[@\w/.-]+\s+to\s+(?:v?\d+(?:\.\d+)+(?:-[\w.-]+)?(?![\w-]|\.\w)|(?:(?:a|the)\s+)?(?:fixed|latest|newer|older|stable)\s+version\b|version\s+v?\d)/i.test(text) ||
    /\b(?:upgrade|update|bump|move|downgrade|pin)\s+[@\w/.-]+@v?\d/i.test(text);
}

export function supportsPackagePlanning(task: Task) {
  return !task.kind && !task.feature_work && !task.reverts && !task.proposal_id && !task.proposal_ids?.length;
}

export function packageRegistryAccess(text: string) {
  if (/\b(?:registry\.npmjs\.(?:org|com)|package (?:cdn|registry)|cdn\.jsdelivr\.net|unpkg\.com|cocoapods\s+trunk|(?:trunk|cdn)\.cocoapods\.org|pypi(?:\.org)?|files\.pythonhosted\.org|crates\.io)\b/i.test(text)) return true;
  if (/\bnpm\s+(?:view|info|show|registry|(?:package\s+)?metadata)\b/i.test(text)) return true;
  return /\bnpm\s+(?:pack|install)\b/i.test(text) &&
    /\b(?:metadata|registry|network|dns|enotfound|eai_again|resolve host)\b/i.test(text);
}
