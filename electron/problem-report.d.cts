export interface ProblemReportInput {
  version: string;
  installKind: string;
  platform?: string;
  release?: string;
  arch?: string;
  logs?: Array<{ title: string; text: string }>;
  names?: string[];
}
export function redact(text: string, names?: string[]): string;
export function pickProblems(text: string, limit?: number): string[];
export function buildReport(input: ProblemReportInput): string;
export function issueUrl(report: string): string;
