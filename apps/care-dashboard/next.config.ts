import type { NextConfig } from "next";

const config: NextConfig = {
  reactCompiler: true, // automatic memoization: no hand-written useMemo or useCallback in this app
  serverExternalPackages: ["kafkajs", "pg", "@anthropic-ai/claude-agent-sdk"],
};

export default config;
