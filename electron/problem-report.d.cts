export interface ProblemReportInput {
  version: string;
  installKind: string;
  platform?: string;
  release?: string;
  arch?: string;
  logs?: Array<{ title: string; kind?: string; text: string }>;
  names?: string[];
  namesKnown?: boolean;
}
export function redact(text: string, names?: string[]): string;
export function pickProblems(text: string, limit?: number): string[];
export function logDates(files: string[], kind: string): string[];
export function buildReport(input: ProblemReportInput): string;
export function issueUrl(report: string): string;
