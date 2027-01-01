/** The languages whose checks the app can read, and those it only recognises. */
import type { LanguageAdapter } from './adapter';
import { javascript } from './javascript';

export const ADAPTERS: readonly LanguageAdapter[] = [javascript];

/** Named in the view, so that a project isn't shown as empty. Goes away for a language once it has an adapter. */
export const RECOGNISED: readonly { language: string; manifests: readonly string[] }[] = [
  { language: 'Python', manifests: ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt'] },
  { language: 'Rust', manifests: ['Cargo.toml'] },
  { language: 'Go', manifests: ['go.mod'] },
  { language: 'Java or Kotlin', manifests: ['pom.xml', 'build.gradle', 'build.gradle.kts'] },
  { language: 'Ruby', manifests: ['Gemfile'] },
  { language: 'PHP', manifests: ['composer.json'] },
  { language: 'Dart', manifests: ['pubspec.yaml'] }
];
