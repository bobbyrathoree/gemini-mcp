#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { spawn } from 'child_process';

export const DEFAULT_MODEL = 'gemini-3.1-pro-preview';
export const FALLBACK_CHAIN = [
  'gemini-3.1-pro-preview',
  'gemini-3-flash-preview',
  'gemini-2.5-pro',
];

// Types
interface GeminiResponse {
  session_id: string;
  response: string;
  model_used?: string;
  stats?: Record<string, unknown>;
}

interface Session {
  index: number;
  description: string;
  age: string;
  id: string;
}

// Rate limit error patterns
export function isRateLimitError(errorText: string): boolean {
  return errorText.includes('429') ||
    errorText.includes('RESOURCE_EXHAUSTED') ||
    errorText.includes('MODEL_CAPACITY_EXHAUSTED') ||
    errorText.includes('rateLimitExceeded') ||
    errorText.includes('No capacity available');
}

// Low-level: spawn gemini CLI and collect output
function spawnGemini(options: {
  message: string;
  sessionId?: string;
  model: string;
  mode: 'chat' | 'readonly' | 'yolo';
  workingDir?: string;
}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const args = ['-m', options.model, '-o', 'json'];

    if (options.sessionId) {
      args.push('--resume', options.sessionId);
    }

    if (options.mode === 'readonly') {
      args.push('--approval-mode', 'plan');
    } else if (options.mode === 'yolo') {
      args.push('--yolo');
    }

    const proc = spawn('gemini', args, {
      cwd: options.workingDir || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe']
    });

    proc.stdin.write(options.message);
    proc.stdin.end();

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => { stdout += data.toString(); });
    proc.stderr.on('data', (data) => { stderr += data.toString(); });
    proc.on('error', (err) => reject(new Error(`Failed to start gemini: ${err.message}`)));
    proc.on('close', (code) => resolve({ stdout, stderr, code }));
  });
}

// Parse JSON from gemini CLI output using balanced-brace extraction
export function parseGeminiOutput(stdout: string): GeminiResponse {
  let json: GeminiResponse | null = null;
  let searchFrom = 0;
  while (searchFrom < stdout.length) {
    const start = stdout.indexOf('{', searchFrom);
    if (start === -1) break;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < stdout.length; i++) {
      const ch = stdout[i];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\' && inString) { escaped = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
    }

    if (end !== -1) {
      try {
        const candidate = JSON.parse(stdout.substring(start, end + 1));
        if (candidate.session_id) {
          json = candidate as GeminiResponse;
          break;
        }
      } catch {
        // Not valid JSON from this '{', try the next one
      }
    }
    searchFrom = start + 1;
  }

  if (!json) {
    throw new Error(`No valid JSON in output: ${stdout.substring(0, 500)}`);
  }
  return json;
}

// Helper: Run gemini CLI with automatic fallback chain on rate limit
// Tries: gemini-3.1-pro-preview → gemini-3-flash-preview → gemini-2.5-pro
// NOTE: Using spawn() which is safe - it does NOT use a shell
// and passes arguments as an array, preventing injection attacks
async function runGemini(options: {
  message: string;
  sessionId?: string;
  model: string;
  mode: 'chat' | 'readonly' | 'yolo';
  workingDir?: string;
}): Promise<GeminiResponse> {
  // Build the list of models to try: requested model first, then remaining chain models
  const chainIndex = FALLBACK_CHAIN.indexOf(options.model);
  const modelsToTry = chainIndex !== -1
    ? FALLBACK_CHAIN.slice(chainIndex)
    : [options.model, ...FALLBACK_CHAIN.slice(1)];

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    const { stdout, stderr, code } = await spawnGemini({ ...options, model });
    const allOutput = stdout + stderr;

    // If rate limited and there are more models to try, continue to next
    if (isRateLimitError(allOutput) && i < modelsToTry.length - 1) {
      console.error(`Rate limited on ${model}, falling back to ${modelsToTry[i + 1]}`);
      continue;
    }

    // No more fallbacks or not a rate limit error — handle the result
    if (code !== 0 && !stdout) {
      throw new Error(stderr || `Gemini exited with code ${code}`);
    }

    const json = parseGeminiOutput(stdout);
    json.model_used = model;
    return json;
  }

  // Should never reach here, but just in case
  throw new Error('All models in fallback chain exhausted');
}

// Helper: List sessions (using spawn - safe, no shell)
async function listSessions(workingDir?: string): Promise<Session[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn('gemini', ['--list-sessions'], {
      cwd: workingDir || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to list sessions: ${err.message}`));
    });

    proc.on('close', () => {
      // Parse lines like:
      // "  1. Description... (time ago) [uuid]"
      const sessions: Session[] = [];
      const regex = /(\d+)\.\s+(.+?)\s+\((.+?)\)\s+\[([a-f0-9-]+)\]/g;
      let match;
      while ((match = regex.exec(stdout)) !== null) {
        sessions.push({
          index: parseInt(match[1], 10),
          description: match[2].trim(),
          age: match[3],
          id: match[4]
        });
      }
      resolve(sessions);
    });
  });
}

// Helper: Delete session (using spawn - safe, no shell)
async function deleteSession(sessionId: string, workingDir?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn('gemini', ['--delete-session', sessionId], {
      cwd: workingDir || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to delete session: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr || `Delete failed with code ${code}`));
        return;
      }
      resolve(stdout || 'Session deleted');
    });
  });
}

// Create MCP Server
const server = new McpServer({
  name: 'gemini-mcp',
  version: '1.0.0'
});

// Tool: gemini_chat
server.tool(
  'gemini_chat',
  `Send a message to Gemini. Returns response and session_id for continuation.

IMPORTANT SESSION RULES:
1. First call: OMIT session_id to start a NEW conversation. Save the returned session_id.
2. Follow-up calls: Use ONLY the session_id YOU received from YOUR first call.
3. NEVER use session_ids from gemini_list_sessions - those may belong to other agents.
4. If the conversation isn't going well, start fresh by omitting session_id.
5. Each agent should maintain its own isolated session.

MODE GUIDE:
- "readonly" (default): Gemini can read files, browse the web, and use tools, but cannot modify anything. Use for research, code review, web lookups, and information gathering.
- "chat": Gemini can only respond with text. No tool access at all. Use for brainstorming, questions, summarization, or any task that only needs a text response.
- "yolo": Gemini can use all tools without confirmation, including writing files and running commands. Use ONLY when you need Gemini to take action, such as browser automation or file generation.`,
  {
    message: z.string().describe('The message to send to Gemini'),
    session_id: z.string().optional().describe('YOUR session_id from a previous call. OMIT to start new conversation. NEVER use IDs from list_sessions.'),
    model: z.string().default(DEFAULT_MODEL).describe('Model to use (default: gemini-3.1-pro-preview)'),
    mode: z.enum(['chat', 'readonly', 'yolo']).default('readonly').describe('Tool mode. "readonly" (default): can read/browse but not modify. "chat": text-only, no tools. "yolo": full tool access, no confirmation. Use readonly for research, chat for conversation, yolo for actions like browser automation.'),
    working_dir: z.string().optional().describe('Working directory for project context')
  },
  async ({ message, session_id, model, mode, working_dir }) => {
    try {
      const result = await runGemini({
        message,
        sessionId: session_id,
        model: model || DEFAULT_MODEL,
        mode: mode || 'readonly',
        workingDir: working_dir
      });

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            session_id: result.session_id,
            model_used: result.model_used,
            response: result.response
          }, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`
        }],
        isError: true
      };
    }
  }
);

// Tool: gemini_list_sessions
server.tool(
  'gemini_list_sessions',
  `List available Gemini sessions for the current project.

WARNING: These sessions may belong to OTHER agents. Do NOT use these session_ids
to resume conversations - only use the session_id returned from YOUR OWN gemini_chat calls.
This tool is for inspection/debugging only.`,
  {
    working_dir: z.string().optional().describe('Project directory to list sessions from')
  },
  async ({ working_dir }) => {
    try {
      const sessions = await listSessions(working_dir);

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(sessions, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`
        }],
        isError: true
      };
    }
  }
);

// Tool: gemini_delete_session
server.tool(
  'gemini_delete_session',
  'Delete a Gemini session by ID or index',
  {
    session_id: z.string().describe('Session ID (UUID) or index number to delete'),
    working_dir: z.string().optional().describe('Project directory')
  },
  async ({ session_id, working_dir }) => {
    try {
      const result = await deleteSession(session_id, working_dir);

      return {
        content: [{
          type: 'text' as const,
          text: result
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`
        }],
        isError: true
      };
    }
  }
);

// Tool: gemini_get_session
server.tool(
  'gemini_get_session',
  `Get details about a specific Gemini session. For inspection only.
Do NOT use retrieved session_ids to resume - only use YOUR OWN session_id from gemini_chat.`,
  {
    session_id: z.string().describe('Session ID (UUID) or index number'),
    working_dir: z.string().optional().describe('Project directory')
  },
  async ({ session_id, working_dir }) => {
    try {
      const sessions = await listSessions(working_dir);

      // Find by ID or index
      let session: Session | undefined;
      if (session_id.includes('-')) {
        // UUID format
        session = sessions.find(s => s.id === session_id);
      } else {
        // Index format
        const index = parseInt(session_id, 10);
        session = sessions.find(s => s.index === index);
      }

      if (!session) {
        return {
          content: [{
            type: 'text' as const,
            text: `Session not found: ${session_id}`
          }],
          isError: true
        };
      }

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(session, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${(error as Error).message}`
        }],
        isError: true
      };
    }
  }
);

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Use stderr for logging - stdout is for JSON-RPC protocol
  console.error('Gemini MCP server started');
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
