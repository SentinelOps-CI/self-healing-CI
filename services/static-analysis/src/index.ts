export { StaticAnalysisService } from './static-analysis-service.js';
export { Severity, ToolType, createDefaultAnalysisConfig } from './types.js';
export type {
  AnalysisIssue,
  AnalysisResult,
  AnalysisConfig,
  ToolResult,
  StaticAnalysisOptions,
  ESLintConfig,
  ClippyConfig,
  RuffConfig,
  SemgrepConfig,
} from './types.js';
export type {
  Analyzer,
  AnalyzerContext,
  ExecFileFn,
} from './analyzers/index.js';
export {
  ESLintAnalyzer,
  ClippyAnalyzer,
  RuffAnalyzer,
  SemgrepAnalyzer,
  parseESLintJson,
  parseClippyJsonLines,
  parseRuffJson,
  parseSemgrepJson,
} from './analyzers/index.js';

import { StaticAnalysisService } from './static-analysis-service.js';
export default StaticAnalysisService;
