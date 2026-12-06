export function optedIn(args: string[]): boolean;
export function runBounded(program: string, args: string[], options: {
  cwd?: string; env: NodeJS.ProcessEnv; timeout: number;
}): Promise<
  | { kind: 'closed'; status: number | null; signal: string | null; stdout: string; stderr: string }
  | { kind: 'deadline' | 'output-limit' | 'spawn-error'; accessMarker?: 'accessed' }
>;
export function observe(input: unknown): string;
export function evaluateCheck(expected: 'marker' | 'accessed' | 'denied', control: unknown, child: unknown, parent: unknown): string;
export function fixtureReport(): {
  fixture: string; qualification: string; route: { selected: string; effective: string; authenticatedTurn: string };
};
