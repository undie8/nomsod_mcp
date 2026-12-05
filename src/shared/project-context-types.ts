export interface ProjectContextParams {
  path: string;
  maxPolicyBytes?: number;
  includeNestedPolicies?: boolean;
  maxSkills?: number;
}

export type ProjectPolicyKind = "agents" | "claude" | "cursor" | "copilot";

export interface ProjectPolicyFile {
  path: string;
  relativePath: string;
  kind: ProjectPolicyKind;
  scope: "root" | "nested";
  content?: string;
  sha256?: string;
  bytes: number;
  truncated: boolean;
  readError?: string;
}

export interface ProjectSkillSummary {
  name: string;
  description: string;
  path: string;
  relativePath: string;
  sourceDir: string;
}

export interface ProjectContextResult {
  inputPath: string;
  resolvedDir: string;
  projectRoot: string;
  rootDetection: {
    matchedBy: string;
    markersFound: string[];
  };
  projectTypes: string[];
  policies: ProjectPolicyFile[];
  skills: ProjectSkillSummary[];
  skillsTruncated: boolean;
  sotIndexPath: string | null;
  activeTasks: string[];
  guidance: string;
}
