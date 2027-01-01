export type DesktopTarget = "mac" | "windows" | "linux";
export function binaryTarget(file: string): DesktopTarget | null;
export function packageProblems(input: { target: DesktopTarget; output: string; source: string; version: string }): string[];
