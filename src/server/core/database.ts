import type { Provider } from "../../shared/types";
import { PROVIDER_IDS } from "../../shared/providers";
import Database from "better-sqlite3";
import path from "node:path";
import type { AppConfig } from "./config";
import { normalizeClaudeModelLabel } from "../../shared/model-label";

export type AppDatabase = Database.Database;

interface ChatConversation {
  chat_id: number;
  provider: Provider;
  provider_session_id: string | null;
  account_id: number;
  account_label: string | null;
  history_file: string | null;
  orchestration_notified_at: string | null;
  active: number;
  // 계정을 바꾸며 적어 둔 때. 지금 대화는 null이다.
  saved_at: string | null;
}

// 채팅별로는 먼저 적어 둔 대화부터 지금 대화까지, 대화별로는 소유한 채팅 하나만 돌려준다(#435).
export function chatConversations(database: AppDatabase, key: { chatId: number } | { provider: Provider; sessionId: string }): ChatConversation[] {
  const sql = "SELECT s.*, a.label AS account_label FROM chat_conversations s LEFT JOIN agent_accounts a ON a.id = s.account_id";
  if ("chatId" in key) return database.prepare(sql + " WHERE s.chat_id = ? ORDER BY s.active, s.saved_at").all(key.chatId) as ChatConversation[];
  return database.prepare(sql + " WHERE s.provider = ? AND s.provider_session_id = ?").all(key.provider, key.sessionId) as ChatConversation[];
}

// 만료된 임시 사용자를 지우되 감사·승인 기록은 행위자만 비워 보존한다.
// 기존 DB의 두 FK가 ON DELETE SET NULL 없이 생성돼 있어 먼저 참조를 끊지 않으면 사용자 삭제가 실패한다.
export function deleteExpiredTemporaryUsers(database: AppDatabase): number {
  return database.transaction(() => {
    const cutoff = (database.prepare("SELECT datetime('now') AS value").get() as { value: string }).value;
    database.prepare(`
      UPDATE audit_logs SET user_id = NULL
      WHERE user_id IN (
        SELECT id FROM users WHERE temporary_expires_at IS NOT NULL AND temporary_expires_at <= ?
      )
    `).run(cutoff);
    database.prepare(`
      UPDATE approvals SET decided_by = NULL
      WHERE decided_by IN (
        SELECT id FROM users WHERE temporary_expires_at IS NOT NULL AND temporary_expires_at <= ?
      )
    `).run(cutoff);
    return database.prepare(
      "DELETE FROM users WHERE temporary_expires_at IS NOT NULL AND temporary_expires_at <= ?",
    ).run(cutoff).changes;
  })();
}

const schema = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin' CHECK(role IN ('admin', 'user')),
  access_scope TEXT NOT NULL DEFAULT 'standard' CHECK(access_scope IN ('standard', 'test_only')),
  temporary_expires_at TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  last_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  last_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  chat_view_mode TEXT NOT NULL DEFAULT 'chat' CHECK(chat_view_mode IN ('chat', 'terminal')),
  password_changed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 내부망에서 관리자가 등록한 Android Keystore 공개키만 저장한다. 개인키는 기기 밖으로 나오지 않는다.
CREATE TABLE IF NOT EXISTS mobile_trusted_devices (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT,
  biometric_public_key TEXT,
  UNIQUE(user_id, key_fingerprint)
);

-- 로그인한 세션으로 이 기기를 쓴 적이 있는 WAM 주소. 기기 서명만으로 하는 로그인은 이 주소와 대표 주소에서만 받는다.
CREATE TABLE IF NOT EXISTS mobile_trust_origins (
  device_id TEXT NOT NULL REFERENCES mobile_trusted_devices(id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (device_id, origin)
);

-- AI가 조작할 수 있게 켠 휴대폰(#372). 행이 없으면 이 기능을 모르는 옛 앱이다. push_token은 자는 앱을 깨울 때 쓴다.
CREATE TABLE IF NOT EXISTS phone_controls (
  device_id TEXT PRIMARY KEY REFERENCES mobile_trusted_devices(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  app_version INTEGER NOT NULL DEFAULT 0,
  push_token TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS web_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  mobile_trusted_device_id TEXT REFERENCES mobile_trusted_devices(id) ON DELETE SET NULL,
  network_access_allowed INTEGER NOT NULL DEFAULT 1 CHECK(network_access_allowed IN (0, 1)),
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reauthenticated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS login_rate_limit_buckets (
  scope TEXT NOT NULL CHECK(scope IN ('ip', 'account')),
  key_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at_ms INTEGER NOT NULL DEFAULT 0,
  blocked_until_ms INTEGER NOT NULL DEFAULT 0,
  audited_block_until_ms INTEGER NOT NULL DEFAULT 0,
  last_seen_at_ms INTEGER NOT NULL,
  PRIMARY KEY(scope, key_hash)
);

CREATE TABLE IF NOT EXISTS user_mfa (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  encrypted_secret TEXT NOT NULL,
  nonce TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  last_used_step INTEGER,
  enabled_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_mfa_recovery_codes (
  user_id INTEGER NOT NULL REFERENCES user_mfa(user_id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id, code_hash)
);

CREATE TABLE IF NOT EXISTS mfa_login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 관리자가 발급한 숫자 코드는 원문을 저장하지 않고 한 번만 임시 사용자 세션으로 교환한다.
CREATE TABLE IF NOT EXISTS one_time_login_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  issued_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 외부망 앱 인증 challenge는 웹 세션당 하나만 두고 짧은 만료와 1회 사용을 강제한다.
CREATE TABLE IF NOT EXISTS mobile_trust_challenges (
  web_session_id INTEGER PRIMARY KEY REFERENCES web_sessions(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES mobile_trusted_devices(id) ON DELETE CASCADE,
  challenge_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 앱 지문 등록·본인 확인 challenge는 웹 세션당 하나만 두고 용도(purpose)를 서명 문구와 함께 고정한다.
CREATE TABLE IF NOT EXISTS mobile_biometric_challenges (
  web_session_id INTEGER PRIMARY KEY REFERENCES web_sessions(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES mobile_trusted_devices(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK(purpose IN ('enroll', 'reauth')),
  challenge_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 로그인 쿠키가 없는 새 외부 origin은 등록 기기 서명으로만 짧은 challenge를 소비해 세션을 만든다.
CREATE TABLE IF NOT EXISTS mobile_trust_login_challenges (
  device_id TEXT PRIMARY KEY REFERENCES mobile_trusted_devices(id) ON DELETE CASCADE,
  challenge_hash TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual', 'discovered')),
  active INTEGER NOT NULL DEFAULT 1,
  projectless INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  provider_session_id TEXT,
  tmux_name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'stopped',
  title TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'user' CHECK(origin IN ('user', 'delegation')),
  history_file TEXT,
  model TEXT,
  git_branch TEXT,
  worktree_path TEXT,
  workspace_validation_status TEXT CHECK(workspace_validation_status IN ('valid', 'needs_review')),
  workspace_validation_json TEXT,
  last_error TEXT,
  last_user_activity_at TEXT,
  conversation_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider, provider_session_id)
);

-- Codex처럼 새 session ID를 실행 전에 지정할 수 없는 공급자의 첫 기록을 정확한 웹 채팅에 붙인다.
-- 같은 프로젝트에 빈 터미널이 여러 개 떠 있어도 생성 순서나 일시적인 busy 상태로 추측하지 않고,
-- 실제로 그 채팅에 전달한 첫 프롬프트와 JSONL의 첫 user 메시지를 대조한다.
-- 기록 파일을 마지막으로 읽은 결과. 바뀌지 않은 파일을 서버를 켤 때마다 다시 읽지 않는 데 쓴다(#198).
CREATE TABLE IF NOT EXISTS history_file_states (
  file TEXT PRIMARY KEY,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  -- 읽는 코드의 지문. 다르면 다시 읽는다.
  reader TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('chat', 'hidden', 'empty', 'blocked')),
  chat_id INTEGER,
  history_file TEXT,
  session_id TEXT,
  cwd TEXT,
  last_message_id TEXT,
  turn_ended_at TEXT,
  unfinished INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS chat_history_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 서버 재시작 뒤에도 유지되는 매일 프롬프트 일정. 새 채팅 방식은 provider/account를, 기존 채팅
-- 방식은 chat_id를 사용하며 마지막 실행 날짜를 현지 날짜로 선점해 같은 날 중복 실행을 막는다.
CREATE TABLE IF NOT EXISTS prompt_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('new_chat', 'existing_chat')),
  provider TEXT CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL,
  chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  prompt TEXT NOT NULL,
  daily_time TEXT NOT NULL,
  timezone TEXT NOT NULL,
  -- 값이 있으면 이 현지 날짜에 한 번만 실행하고 끈다(#99). 비어 있으면 매일 반복한다.
  run_date TEXT,
  -- 매주 실행할 요일(0=일요일). "1,3,5"처럼 저장하며 비어 있으면 매일이다(#161).
  weekdays TEXT,
  -- 값이 있으면 시각 대신 이 간격(분)마다 next_run_at에 실행한다(#161).
  interval_minutes INTEGER,
  next_run_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  last_run_date TEXT,
  last_run_at TEXT,
  last_status TEXT CHECK(last_status IN ('running', 'success', 'error')),
  last_error TEXT,
  last_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_prompt_schedules_due ON prompt_schedules(enabled, daily_time);

-- 계정마다 저장한 자주 쓰는 문구(#160).
CREATE TABLE IF NOT EXISTS quick_prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_quick_prompts_user ON quick_prompts(user_id, id);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  request_type TEXT NOT NULL,
  request_payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  decision TEXT,
  decided_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS usage_status (
  provider TEXT PRIMARY KEY,
  monitor_status TEXT NOT NULL DEFAULT 'starting',
  data_status TEXT NOT NULL DEFAULT 'unavailable',
  error_code TEXT,
  summary TEXT,
  used_percent REAL,
  remaining_percent REAL,
  reset_at TEXT,
  details_json TEXT,
  last_checked_at TEXT,
  last_success_at TEXT
);

-- 대표 사용량 창의 예정 초기화와 발송 여부를 보존해 재시작 뒤에도 중복 없이 알린다.
CREATE TABLE IF NOT EXISTS usage_reset_schedules (
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  account_id INTEGER NOT NULL REFERENCES agent_accounts(id) ON DELETE CASCADE,
  window_id TEXT NOT NULL,
  scheduled_reset_at TEXT NOT NULL,
  used_percent REAL,
  notified_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(provider, account_id, window_id)
);

-- 한 번 정상 검증된 에이전트 연동은 재시작 뒤에도 무거운 CLI 상태 검사를 반복하지 않는다.
CREATE TABLE IF NOT EXISTS agent_integration_status (
  provider TEXT PRIMARY KEY CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  cli_path TEXT NOT NULL,
  version TEXT,
  verified_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  channel_id TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  slack_ts TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Slack·Discord에서 일을 시키는 연동(#166). 토큰은 credential vault에만 두고 여기에는 ID만 둔다.
CREATE TABLE IF NOT EXISTS messenger_settings (
  service TEXT PRIMARY KEY CHECK (service IN ('slack', 'discord')),
  enabled INTEGER NOT NULL DEFAULT 0,
  bot_token_vault_id TEXT REFERENCES credential_vault_entries(id) ON DELETE SET NULL,
  app_token_vault_id TEXT REFERENCES credential_vault_entries(id) ON DELETE SET NULL,
  allowed_users TEXT NOT NULL DEFAULT '[]',
  approvers TEXT NOT NULL DEFAULT '[]',
  allowed_channels TEXT NOT NULL DEFAULT '[]',
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'claude',
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 메신저 스레드와 WAM 채팅의 짝. Discord DM은 스레드가 없어 thread_id가 빈 문자열이다.
CREATE TABLE IF NOT EXISTS messenger_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(service, channel_id, thread_id)
);

-- 메신저로 보낸 요청 가운데 답을 아직 올리지 않은 것.
CREATE TABLE IF NOT EXISTS messenger_prompts (
  entry_id TEXT PRIMARY KEY REFERENCES chat_prompt_queue(id) ON DELETE CASCADE,
  thread_ref INTEGER NOT NULL REFERENCES messenger_threads(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'done')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 허용·거부 버튼을 붙여 보낸 메시지. 다른 곳에서 처리되면 버튼을 지운다.
CREATE TABLE IF NOT EXISTS messenger_approvals (
  approval_id TEXT NOT NULL,
  thread_ref INTEGER NOT NULL REFERENCES messenger_threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  PRIMARY KEY (approval_id, thread_ref)
);

-- 네 공급자의 채팅이 함께 따르는 규칙과 결정(#165). project_id가 없으면 모든 프로젝트에 적용한다. active가 0이면 사용자의 확인을 기다린다.
CREATE TABLE IF NOT EXISTS shared_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('user', 'agent')),
  chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 목표와 완료 기준을 정해 작업과 평가를 되풀이한 기록(#164). 채팅마다 하나만 진행한다.
CREATE TABLE IF NOT EXISTS goal_runs (
  id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  criteria TEXT NOT NULL,
  judge_provider TEXT NOT NULL,
  max_rounds INTEGER NOT NULL,
  round INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'rounds', 'usage', 'question', 'stopped', 'failed')),
  phase TEXT NOT NULL DEFAULT 'sending' CHECK (phase IN ('sending', 'working', 'judging')),
  prompt TEXT NOT NULL DEFAULT '',
  prompt_at TEXT,
  idle_since TEXT,
  judge_chat_id INTEGER,
  delegation_id TEXT,
  judge_failures INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS goal_runs_running ON goal_runs(chat_id) WHERE status = 'running';

-- 제한시간이 있는 과제를 계획·구현·검증·제출 준비로 나눠 진행한 기록(#211). 채팅마다 하나만 진행한다.
CREATE TABLE IF NOT EXISTS assignment_runs (
  id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  task TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  wrap_up_at TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'plan' CHECK (phase IN ('plan', 'build', 'verify', 'package')),
  step TEXT NOT NULL DEFAULT 'sending' CHECK (step IN ('sending', 'working', 'waiting')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'expired', 'stopped', 'failed')),
  round INTEGER NOT NULL DEFAULT 1,
  prompt TEXT NOT NULL DEFAULT '',
  prompt_at TEXT,
  idle_since TEXT,
  reminded INTEGER NOT NULL DEFAULT 0,
  commit_asks INTEGER NOT NULL DEFAULT 0,
  plan TEXT NOT NULL DEFAULT '',
  checks_json TEXT NOT NULL DEFAULT '[]',
  report TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ended_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS assignment_runs_running ON assignment_runs(chat_id) WHERE status = 'running';

-- 내 프로젝트의 취약점을 찾고 확인하고 고친 기록(#213). 채팅마다 하나만 진행한다. 결과는 이 컴퓨터에만 둔다.
CREATE TABLE IF NOT EXISTS security_scans (
  id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL,
  head_commit TEXT,
  phase TEXT NOT NULL DEFAULT 'map' CHECK (phase IN ('map', 'find', 'confirm', 'fix', 'retest')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'stopped', 'failed')),
  tasks_json TEXT NOT NULL DEFAULT '[]',
  findings_json TEXT NOT NULL DEFAULT '[]',
  overview TEXT NOT NULL DEFAULT '',
  notes_json TEXT NOT NULL DEFAULT '[]',
  repeat INTEGER NOT NULL DEFAULT 0, -- 1이면 고른 것이 모두 해결될 때까지 고치기를 되풀이한다(#215).
  round INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL DEFAULT '',
  prompt_at TEXT,
  idle_since TEXT,
  detail TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '', -- 검사, 고치기, 다시 확인을 시작할 때마다 새로 정한다. 멈춘 실행의 늦은 결과를 가려낸다.
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
-- 취약점을 고치기 전에 있던, 사용자가 본 적 없는 파일의 기억. 채팅이나 프로젝트를 지워도 커밋은 남으므로 저장소(git-common-dir)마다 따로 둔다.
CREATE TABLE IF NOT EXISTS security_scan_memory (
  repository TEXT PRIMARY KEY,
  memory_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS security_scans_running ON security_scans(chat_id) WHERE status = 'running';

-- 과제 종류마다 사용자가 저장해 둔 확인 항목과 제출물(#211).
CREATE TABLE IF NOT EXISTS assignment_presets (
  type TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 채팅의 PR에 온 새 리뷰와 실패한 검사를 그 채팅에 넘기는 설정(#163). seen은 이미 넘긴 의견, failed_sha는 실패를 알린 커밋이다.
CREATE TABLE IF NOT EXISTS pr_watches (
  chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  pr_number INTEGER,
  manual INTEGER NOT NULL DEFAULT 0,
  pr_url TEXT NOT NULL DEFAULT '',
  pr_title TEXT NOT NULL DEFAULT '',
  max_rounds INTEGER NOT NULL,
  rounds INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'watching', 'limit', 'closed', 'error')),
  detail TEXT NOT NULL DEFAULT '',
  seen TEXT,
  failed_sha TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  checked_at TEXT,
  bots TEXT
);

-- 같은 메시지를 두 번 실행하지 않게 받은 메시지 ID를 남기고, 꺼져 있던 동안 온 것을 찾을 기준으로 쓴다.
CREATE TABLE IF NOT EXISTS messenger_events (
  service TEXT NOT NULL,
  message_key TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL,
  direct INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (service, message_key)
);

CREATE TABLE IF NOT EXISTS slack_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bot_token TEXT,
  bot_token_vault_id TEXT REFERENCES credential_vault_entries(id) ON DELETE SET NULL,
  channel_id TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- WAM이 직접 받은 자격증명만 별도 master key로 암호화한다. 공급자 CLI의 공식 로그인
-- 디렉터리는 이 테이블로 가져오지 않으며, 암호문도 용도·소유 범위와 묶어 바꿔치기를 막는다.
CREATE TABLE IF NOT EXISTS credential_vault_entries (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK(owner_type IN ('system', 'project')),
  owner_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  secret_name TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  nonce TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_type, owner_id, purpose, secret_name)
);

-- MCP 설정 파일에는 이 바인딩이 가리키는 환경변수 참조만 기록한다. 원문은 실행 직전의
-- 짧은 내부 lease 동안에만 복호화되고 API·감사 로그에는 반환하지 않는다.
CREATE TABLE IF NOT EXISTS credential_vault_mcp_bindings (
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  server_name TEXT NOT NULL,
  field_kind TEXT NOT NULL CHECK(field_kind IN ('env', 'header')),
  field_name TEXT NOT NULL,
  env_var TEXT NOT NULL,
  credential_id TEXT NOT NULL REFERENCES credential_vault_entries(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(provider, project_id, server_name, field_kind, field_name)
);

CREATE TABLE IF NOT EXISTS credential_vault_leases (
  id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL REFERENCES credential_vault_entries(id) ON DELETE CASCADE,
  consumer TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 범용 outbound webhook의 URL은 path/query 자체에 토큰이 포함될 수 있어 HMAC secret과 함께
-- vault ID만 저장한다. 공개 설정 API에는 endpoint_host 외 원문을 반환하지 않는다.
CREATE TABLE IF NOT EXISTS webhook_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  endpoint_vault_id TEXT REFERENCES credential_vault_entries(id) ON DELETE SET NULL,
  signing_secret_vault_id TEXT REFERENCES credential_vault_entries(id) ON DELETE SET NULL,
  endpoint_host TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 다른 알림 채널과 독립된 이벤트별 전송 원장. URL·payload·signature는 보존하지 않는다.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('sending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_http_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS remote_worker_hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  hostname TEXT NOT NULL,
  port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
  username TEXT NOT NULL,
  workspace_root TEXT,
  host_key TEXT NOT NULL,
  host_key_fingerprint TEXT NOT NULL,
  private_key_credential_id TEXT NOT NULL REFERENCES credential_vault_entries(id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'unverified' CHECK(status IN ('unverified', 'ready', 'unreachable', 'incompatible')),
  protocol_version TEXT,
  worker_version TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  last_latency_ms INTEGER,
  last_error TEXT,
  last_probed_at TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 다른 WAM 설치본을 연결할 때만 사용한다. 이 테이블이 비어 있으면 기존 단일 설치본 동작은 그대로다.
CREATE TABLE IF NOT EXISTS federation_agent_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  -- 이 토큰을 가진 메인이 할 수 있는 일. view는 상태 조회만 된다(#275).
  access TEXT NOT NULL DEFAULT 'full' CHECK(access IN ('full', 'view')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT
);

-- 쓰던 브라우저의 로그인을 프로젝트의 WAM 브라우저로 보내는 연결(#290). node_id가 비어 있으면 이 컴퓨터의 프로젝트다.
CREATE TABLE IF NOT EXISTS browser_links (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  node_id TEXT REFERENCES federation_nodes(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT
);

-- 이 컴퓨터가 먼저 접속해 둘 메인 WAM(#167). 통로 열쇠와 접속 토큰은 credential vault에만 둔다.
CREATE TABLE IF NOT EXISTS federation_uplinks (
  id TEXT PRIMARY KEY,
  main_url TEXT NOT NULL,
  node_id TEXT NOT NULL,
  secret_credential_id TEXT NOT NULL REFERENCES credential_vault_entries(id) ON DELETE RESTRICT,
  agent_token_id TEXT NOT NULL REFERENCES federation_agent_tokens(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 컴퓨터 연결 설정. direct는 링크로 연결한 컴퓨터와 가능하면 직접 통신할지다(#167).
CREATE TABLE IF NOT EXISTS federation_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  direct INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS federation_nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  base_url TEXT NOT NULL,
  token_credential_id TEXT NOT NULL REFERENCES credential_vault_entries(id) ON DELETE RESTRICT,
  -- 공급자 설정 동기화 모드(#136). follow만 메인 설정을 받는다. 기존 연결이 덮어써지지 않게 기본은 independent.
  settings_mode TEXT NOT NULL DEFAULT 'independent' CHECK(settings_mode IN ('follow', 'independent')),
  -- 링크로 연결한 컴퓨터만 값이 있다. 그 컴퓨터가 메인으로 먼저 접속한다(#167).
  tunnel_key_credential_id TEXT REFERENCES credential_vault_entries(id) ON DELETE RESTRICT,
  tunnel_token_hash TEXT,
  -- 그 컴퓨터가 마지막으로 알려 준 권한. 정하고 막는 쪽은 그 컴퓨터다(#275).
  access TEXT NOT NULL DEFAULT 'full' CHECK(access IN ('full', 'view')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS remote_worker_project_mappings (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES remote_worker_hosts(id) ON DELETE CASCADE,
  remote_path TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(host_id, remote_path)
);

CREATE TABLE IF NOT EXISTS remote_worker_dispatches (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  mapping_id TEXT NOT NULL REFERENCES remote_worker_project_mappings(id) ON DELETE RESTRICT,
  host_id TEXT NOT NULL REFERENCES remote_worker_hosts(id) ON DELETE RESTRICT,
  capability TEXT NOT NULL CHECK(capability IN ('build', 'test', 'verify', 'preview')),
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('dispatching', 'queued', 'running', 'completed', 'failed', 'unknown')),
  remote_dispatch_id TEXT,
  summary TEXT,
  last_error TEXT,
  last_latency_ms INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(task_id, idempotency_key),
  UNIQUE(host_id, remote_dispatch_id)
);

CREATE TRIGGER IF NOT EXISTS cleanup_orphaned_mcp_credential
AFTER DELETE ON credential_vault_mcp_bindings
BEGIN
  DELETE FROM credential_vault_entries
  WHERE id = OLD.credential_id
    AND NOT EXISTS (SELECT 1 FROM credential_vault_mcp_bindings WHERE credential_id = OLD.credential_id);
END;

CREATE TABLE IF NOT EXISTS ntfy_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  topic TEXT,
  server_url TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 오래 아무 활동이 없는 채팅 터미널의 자동 종료 정책. 되돌릴 수 없는 동작이라 관리자가 언제든
-- 끌 수 있도록 DB에 정책을 두고, 기준 시간도 운영 상황에 맞춰 늘릴 수 있게 한다.
CREATE TABLE IF NOT EXISTS idle_chat_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1,
  timeout_hours INTEGER NOT NULL DEFAULT 24,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 실기기 시험 접속(#371). 켜 두었는지만 남기고, 접속에 쓰는 값과 시험 계정의 상태는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS test_access_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS cli_prompt_automation_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auto_update INTEGER NOT NULL DEFAULT 0,
  auto_trust INTEGER NOT NULL DEFAULT 0,
  auto_approve INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Slack과 별도 테이블로 둔다: ntfy는 채널 개념(channel_id) 없이 topic 하나뿐이고, 전송 성공/실패가
-- Slack과 독립적이라 같은 이벤트라도 각자 따로 재시도·기록해야 한다.
CREATE TABLE IF NOT EXISTS ntfy_deliveries (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Android 앱이 로그인 세션으로 등록한 FCM 대상이다. 토큰은 API 응답·로그에 다시 노출하지 않고
-- Firebase 전송과 토큰 회전 시 교체에만 사용한다.
CREATE TABLE IF NOT EXISTS push_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL DEFAULT 'android' CHECK(platform IN ('android')),
  token TEXT NOT NULL UNIQUE,
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Slack·ntfy와 마찬가지로 FCM도 이벤트·기기별 성공 여부를 독립적으로 기록한다.
CREATE TABLE IF NOT EXISTS fcm_deliveries (
  event_id TEXT NOT NULL,
  device_id INTEGER NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(event_id, device_id)
);

-- 알림 본문은 보관하지 않는다. 연결된 중앙 WAM이 원격 이벤트를 읽어 푸시만 집계한다.
CREATE TABLE IF NOT EXISTS push_event_journal (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  title TEXT,
  body TEXT,
  chat_id INTEGER,
  shared_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 관리자가 다시 보지 않기로 한 외부 접속 보안 안내(#153).
CREATE TABLE IF NOT EXISTS deployment_security_dismissals (
  code TEXT PRIMARY KEY,
  dismissed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 연결된 컴퓨터의 채팅마다 앱 푸시에 실을 번호를 하나씩 정한다(#155).
CREATE TABLE IF NOT EXISTS federation_chat_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL REFERENCES federation_nodes(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  UNIQUE(node_id, chat_id)
);

-- 전체 현황(#271). computer_id는 이 컴퓨터면 'local', 아니면 federation_nodes.id다. mode가 비면 기본값을 쓴다.
CREATE TABLE IF NOT EXISTS computer_watch (
  computer_id TEXT PRIMARY KEY,
  mode TEXT CHECK(mode IN ('always', 'sometimes')),
  last_response_at TEXT,
  muted_until TEXT,
  alert_limits TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 다른 컴퓨터에 브라우저 자리를 만든 프로젝트(#396). 프로젝트를 지우면 그 컴퓨터에 남은 로그인도 지우고 이 줄을 뺀다.
CREATE TABLE IF NOT EXISTS browser_seats (
  node_id TEXT NOT NULL REFERENCES federation_nodes(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL,
  PRIMARY KEY (node_id, project_id)
);

-- 채팅이 자리를 만든 컴퓨터(#396). 다른 컴퓨터로 바꾼 뒤에도 앞서 허용한 사이트를 설정에서 보고 거둘 수 있게 남긴다.
CREATE TABLE IF NOT EXISTS browser_seat_chats (
  node_id TEXT NOT NULL REFERENCES federation_nodes(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  PRIMARY KEY (node_id, chat_id)
);

-- 다른 컴퓨터가 이 WAM의 자리를 알아보는 번호(#396). 연결을 다시 해도 같다.
CREATE TABLE IF NOT EXISTS browser_seat_owner (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL
);

-- 외부 감시 서비스에 보내는 생존 신호(#274). 주소는 비밀이라 보관함에 두고 화면에는 host만 보인다.
CREATE TABLE IF NOT EXISTS heartbeat_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  url_vault_id TEXT NOT NULL,
  host TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 컴퓨터 이상 알림(#272). closed_at이 비어 있으면 아직 이어지는 일이다. sends는 지금 문구를 보내 본 횟수다.
CREATE TABLE IF NOT EXISTS computer_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  computer_id TEXT NOT NULL,
  computer_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('offline', 'disk', 'memory')),
  target TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL CHECK(level IN ('warn', 'danger')),
  percent REAL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  sends INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_computer_alerts_open ON computer_alerts(computer_id, kind, target) WHERE closed_at IS NULL;

-- 웹사이트·장비·백업 확인(#278). target에는 물음표 뒤를 뺀 주소를 두고, 뺀 것이 있으면 전체 주소를 보관함에 둔다.
-- revision은 확인하는 사이 설정이 바뀌었는지 볼 때 쓴다.
CREATE TABLE IF NOT EXISTS watch_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('web', 'device', 'backup')),
  name TEXT NOT NULL,
  target TEXT NOT NULL,
  url_vault_id TEXT,
  max_age_days INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  restore_checked_on TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 다른 감시 도구의 알림을 받는 주소(#278). 주소에 든 값은 만들 때 한 번만 보이고 해시만 남긴다.
CREATE TABLE IF NOT EXISTS watch_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  last_received_at TEXT,
  created_at TEXT NOT NULL
);

-- 확인에서 나온 문제와 받은 알림(#278). closed_at이 비어 있으면 이어지는 일이다. notice는 보낼 문구와 그 문구를 정한 때, sends는 보내 본 횟수다. note는 끝을 모르는 소식이다.
CREATE TABLE IF NOT EXISTS watch_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER,
  source_id INTEGER,
  kind TEXT NOT NULL CHECK(kind IN ('response', 'certificate', 'backup', 'received')),
  key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  level TEXT NOT NULL CHECK(level IN ('warn', 'danger')),
  note INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 1,
  opened_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  closed_at TEXT,
  notice_title TEXT NOT NULL,
  notice_body TEXT NOT NULL,
  notice_at TEXT NOT NULL,
  sends INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_alerts_open ON watch_alerts(COALESCE(item_id, 0), COALESCE(source_id, 0), kind, key) WHERE closed_at IS NULL;

-- 도커·서비스 보기(#276). 이 컴퓨터에서 허용해야 켜진다. 등록한 서비스와 5분마다의 사용률만 두고 로그는 저장하지 않는다.
CREATE TABLE IF NOT EXISTS host_service_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS watched_services (
  name TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- 재시작해도 된다고 등록한 대상과 그 결과(#277). 결과의 id는 화면이 정한 번호라 같은 요청이 두 번 와도 한 번만 실행한다.
CREATE TABLE IF NOT EXISTS restart_targets (
  kind TEXT NOT NULL CHECK(kind IN ('container', 'service')),
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (kind, name)
);
CREATE TABLE IF NOT EXISTS service_restarts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('running', 'done', 'failed', 'denied', 'unknown')),
  error TEXT NOT NULL DEFAULT '',
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS metric_history (
  at INTEGER PRIMARY KEY,
  cpu REAL,
  memory REAL,
  disk REAL
);

CREATE TABLE IF NOT EXISTS federation_push_cursors (
  node_id TEXT PRIMARY KEY REFERENCES federation_nodes(id) ON DELETE CASCADE,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- rate_limit_options 화면에서 "재설정까지 대기"를 자동 선택한 채팅을 기록해둔다.
-- 실제 리셋 시각이 되면 rate-limit-resume 서비스가 이 목록을 보고 "계속"을 보내 이어가게 한다.
CREATE TABLE IF NOT EXISTS rate_limit_waits (
  chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  resume_after TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 턴이 끝날 때마다 한 줄을 checking으로 적고 무엇으로 끝났는지 한 번만 확정한다(#400). 알림, 메신저, 위임, 반복 작업은 이 줄만 읽는다.
-- outcome은 기록에서 읽은 끝이고, 화면에서 한도를 본 것만 적은 줄은 비어 있다. notice와 held_for는 완료 알림을 보낼지와 미루는 까닭이다.
CREATE TABLE IF NOT EXISTS turn_results (
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  ended_at TEXT NOT NULL,
  question_id TEXT,
  asked_at TEXT,
  next_asked_at TEXT,
  last_message_id TEXT,
  outcome TEXT CHECK(outcome IN ('answer', 'error', 'stopped', 'limit')),
  detail TEXT,
  state TEXT NOT NULL DEFAULT 'checking' CHECK(state IN ('checking', 'answer', 'error', 'stopped', 'limit')),
  seen_at TEXT NOT NULL,
  notice TEXT CHECK(notice IN ('wanted', 'sent', 'none')),
  held_for TEXT,
  PRIMARY KEY (chat_id, ended_at)
);
CREATE INDEX IF NOT EXISTS idx_turn_results_open ON turn_results(chat_id) WHERE state = 'checking' OR notice = 'wanted';

-- 한도에 걸리면 다른 계정이나 AI의 새 채팅으로 넘길지 채팅마다 정한다(#234). provider가 비어 있으면 알아서 고른다.
-- next_chat_id는 넘겨받은 채팅, limited_until은 그 계정을 다시 고르지 않을 시각이다.
CREATE TABLE IF NOT EXISTS limit_handovers (
  chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  provider TEXT,
  account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL,
  next_chat_id INTEGER,
  limited_until TEXT,
  detail TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- 사용량을 이미 합친 서브에이전트 기록 파일과 그때의 크기·시각. 바뀐 파일만 다시 읽는다(#238).
-- file이 'backfill'인 줄은 지난 채팅을 어디까지 훑었는지(채팅 id)다.
CREATE TABLE IF NOT EXISTS subagent_usage_files (
  file TEXT PRIMARY KEY,
  signature TEXT NOT NULL
);

-- 토큰 사용량을 이미 합친 세션 백업. 서버를 켤 때마다 모든 백업을 다시 읽지 않는 데 쓴다(#205).
CREATE TABLE IF NOT EXISTS backup_usage_files (
  backup_id TEXT PRIMARY KEY,
  signature TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_snapshots (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  parent_delegation_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  source_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  target_chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  history_prompt TEXT,
  -- 다른 컴퓨터(메인)의 채팅이 맡긴 작업이면 그 부모를 알아볼 이름(#168). 부모가 이 DB에 없으므로 source_chat_id는 비어 있다.
  external_parent TEXT,
  -- 자동으로 고른 컴퓨터·계정·모델과 이유(#169). 직접 정해 맡겼으면 비어 있다.
  route_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'sent', 'failed')),
  error TEXT,
  baseline_message_count INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 메인이 취소한 작업의 요청 키. 취소보다 늦게 도착한 시작 요청을 실행하지 않게 남긴다.
CREATE TABLE IF NOT EXISTS cancelled_delegations (
  idempotency_key TEXT PRIMARY KEY,
  cancelled_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 코드 리뷰에 쓸 모델의 기본값(#316). 순서대로 1순위와 2순위다.
CREATE TABLE IF NOT EXISTS review_model_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  models_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 맡길 작업에 맞는 컴퓨터·계정·모델을 고르는 기준과 직접 정한 모델 표(#169).
CREATE TABLE IF NOT EXISTS work_routing_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Claude CLI가 기록 파일에 쓰지 않은 턴의 마지막 답(#217). 기록에서 되살아나면 지운다.
CREATE TABLE IF NOT EXISTS lost_replies (
  history_file TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 연결된 다른 컴퓨터에 맡긴 작업(#168). 실제 자식 채팅과 위임 기록은 그 컴퓨터에 있고 여기에는 상태와 결과만 둔다.
CREATE TABLE IF NOT EXISTS remote_delegations (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  source_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  node_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  remote_delegation_id TEXT,
  remote_chat_id INTEGER,
  provider TEXT,
  title TEXT,
  prompt TEXT NOT NULL,
  request_json TEXT NOT NULL,
  route_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'sent', 'completed', 'failed')),
  error TEXT,
  result_json TEXT,
  question_id TEXT,
  question TEXT,
  question_seen_at TEXT,
  question_notified_at TEXT,
  offline_since TEXT,
  attention TEXT,
  stop_requested_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

-- 큰 작업을 나눠 여러 컴퓨터에 맡긴 묶음(#170). 끝난 코드는 wam/<id 앞 8자>/main 브랜치에 모은다.
CREATE TABLE IF NOT EXISTS orchestrations (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT,
  source_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'cancelled')),
  base_commit TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  reported_at TEXT,
  stalled_since TEXT,
  stall_notified_at TEXT
);

-- 나눈 작업 하나. attempt는 맡긴 횟수, turn은 같은 자식에게 이어서 시킨 횟수다.
CREATE TABLE IF NOT EXISTS orchestration_tasks (
  orchestration_id TEXT NOT NULL REFERENCES orchestrations(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  depends_json TEXT NOT NULL,
  options_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('waiting', 'running', 'completed', 'failed', 'cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0,
  turn INTEGER NOT NULL DEFAULT 0,
  delegation_id TEXT,
  node_id TEXT,
  node_name TEXT,
  chat_id INTEGER,
  branch TEXT,
  start_commit TEXT,
  resume_node TEXT,
  conflict_rounds INTEGER NOT NULL DEFAULT 0,
  commit_asked INTEGER NOT NULL DEFAULT 0,
  route_json TEXT,
  result TEXT,
  note TEXT,
  error TEXT,
  started_at TEXT,
  completed_at TEXT,
  PRIMARY KEY(orchestration_id, key)
);

-- 위임받은 자식이 부모에게 남긴 질문. open(답 대기) → answered(답을 받았으나 자식에게 아직 못 넣음) → delivered.
-- 답이 전달될 때까지 해당 위임은 완료·실패로 확정하지 않는다(#100).
CREATE TABLE IF NOT EXISTS delegation_questions (
  id TEXT PRIMARY KEY,
  delegation_id TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  answer TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'answered', 'delivered', 'failed')),
  seen_at TEXT,
  notified_at TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);

-- 서버가 라운드를 진행하는 에이전트 토론(#99). 재시작해도 이어지도록 진행 상태를 모두 여기 둔다.
CREATE TABLE IF NOT EXISTS discussions (
  id TEXT PRIMARY KEY,
  source_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  topic TEXT NOT NULL,
  max_rounds INTEGER NOT NULL,
  current_round INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
  end_reason TEXT,
  reported_at TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  until_resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS discussion_participants (
  discussion_id TEXT NOT NULL REFERENCES discussions(id) ON DELETE CASCADE,
  seat INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  dropped_reason TEXT,
  PRIMARY KEY (discussion_id, seat)
);

CREATE TABLE IF NOT EXISTS discussion_turns (
  discussion_id TEXT NOT NULL REFERENCES discussions(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  seat INTEGER NOT NULL,
  delegation_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'done', 'failed')),
  content TEXT,
  open_issues INTEGER,
  error TEXT,
  started_at TEXT NOT NULL,
  PRIMARY KEY (discussion_id, round, seat)
);

-- 사용자(user)나 원래 채팅의 에이전트(agent)가 토론에 보낸 의견(#99). round는 참가자에게 전달한 라운드이고, 아직 전달하지 않았으면 NULL이다.
CREATE TABLE IF NOT EXISTS discussion_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discussion_id TEXT NOT NULL REFERENCES discussions(id) ON DELETE CASCADE,
  round INTEGER,
  author TEXT NOT NULL DEFAULT 'user' CHECK(author IN ('user', 'agent')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 공급자별 인증 계정 슬롯. 계정마다 CLI 설정 디렉터리를 따로 두고 실행 시 환경변수로 지정하는 방식이라
-- (Claude는 CLAUDE_CONFIG_DIR, Codex는 CODEX_HOME) 인증 파일을 백업·교체하지 않고도 계정을 나눠 쓸 수 있다.
-- config_dir가 NULL인 행은 CLI 기본 디렉터리(~/.claude, ~/.codex)를 그대로 쓰는 기본 계정으로,
-- 기존 인증을 건드리지 않기 위해 환경변수를 주입하지 않는다.
CREATE TABLE IF NOT EXISTS agent_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  label TEXT NOT NULL,
  slug TEXT NOT NULL,
  config_dir TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider, slug)
);

-- 상태 조회 PTY는 계정마다 하나씩 상시 실행되어 비용이 크므로, 기본은 기본 계정만 조회하고
-- 필요할 때만 등록된 전 계정으로 넓힌다.
CREATE TABLE IF NOT EXISTS usage_monitor_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  scope TEXT NOT NULL DEFAULT 'default' CHECK (scope IN ('default', 'all')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- macOS에서 Claude 로그인 정보를 키체인에서 읽어도 되는지(#207). 행이 없으면 읽지 않는다.
CREATE TABLE IF NOT EXISTS claude_keychain_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 관리자가 "사용 안 함"으로 끈 공급자(#194). 행이 없으면 사용 중으로 본다. 공급자 추가 때마다
-- CHECK 제약 마이그레이션이 필요하지 않도록 공급자 이름 검증은 코드(어댑터 목록)에서 한다.
CREATE TABLE IF NOT EXISTS provider_preferences (
  provider TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 빈 사용량 창을 실제 최소 턴으로 활성화한 마지막 시각과 초기화 창을 계정별로 보존한다.
CREATE TABLE IF NOT EXISTS usage_keepalive_prompts (
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  account_id INTEGER NOT NULL REFERENCES agent_accounts(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  window_key TEXT,
  PRIMARY KEY(provider, account_id)
);

-- 공급자 JSONL이나 채팅 row가 삭제된 뒤에도 메시지별 토큰 사용량과 당시 분류 정보를 보존한다.
CREATE TABLE IF NOT EXISTS token_usage_events (
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  account_id INTEGER,
  account_label TEXT,
  project_id INTEGER,
  project_name TEXT,
  project_path TEXT,
  chat_id INTEGER,
  chat_title TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  -- cache_creation_input_tokens 가운데 5분 캐시 몫. 1시간 캐시와 단가가 달라 따로 둔다(#238).
  cache_creation_5m_tokens INTEGER NOT NULL DEFAULT 0,
  -- 같은 응답을 여러 번 저장한 옛 기록. 지우지 않고 집계에서만 뺀다(#236).
  duplicate INTEGER NOT NULL DEFAULT 0,
  chat_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(provider, session_id, message_id)
);

-- 하나의 명령과 평가 기준을 공유하는 에이전트 비교 실험이다.
CREATE TABLE IF NOT EXISTS experiment_suites (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS experiment_fixtures (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  pinned_commit TEXT NOT NULL,
  size_class TEXT NOT NULL CHECK(size_class IN ('small', 'medium', 'large')),
  language TEXT,
  license TEXT,
  lines_of_code INTEGER,
  setup_command_json TEXT NOT NULL DEFAULT '[]',
  test_command_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'ready', 'rejected')),
  gate_json TEXT NOT NULL DEFAULT '{}',
  mirror_path TEXT,
  review_target_json TEXT,
  finding_taxonomy TEXT,
  ground_truth_json TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- 실험실 테이블(experiments·experiment_*·agent_preset_versions의 source_*): 실험실 코드는 제거했고(#206) 기존 기록만 보존한다.
CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  design_json TEXT NOT NULL DEFAULT '{"schemaVersion":1,"hypothesis":null,"controlledVariables":[],"treatmentVariables":[],"repetitions":1,"randomizeOrder":true}',
  rubric_json TEXT NOT NULL DEFAULT '{}',
  suite_id TEXT REFERENCES experiment_suites(id) ON DELETE SET NULL,
  task_kind TEXT CHECK(task_kind IN ('maintenance', 'greenfield', 'feature', 'security')),
  output_contract TEXT NOT NULL DEFAULT 'code_change' CHECK(output_contract IN ('code_change', 'finding_report')),
  fixture_id TEXT REFERENCES experiment_fixtures(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'active', 'archived')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 모델·스킬·하네스·예산 등 한 묶음의 비교 실행 조건을 버전 JSON으로 고정한다.
CREATE TABLE IF NOT EXISTS experiment_variants (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(experiment_id, name)
);

-- 변형을 실제로 한 번 수행한 기록과 실행 시점의 해석된 설정·사용량을 보존한다.
CREATE TABLE IF NOT EXISTS experiment_runs (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  variant_id TEXT NOT NULL REFERENCES experiment_variants(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'preparing', 'running', 'paused', 'evaluating', 'completed', 'failed', 'cancelled', 'budget_exceeded')),
  config_snapshot_json TEXT NOT NULL,
  environment_snapshot_json TEXT NOT NULL DEFAULT '{}',
  baseline_commit TEXT,
  working_directory TEXT,
  provider_run_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens_source TEXT CHECK(total_tokens_source IN ('reported', 'derived')),
  cost_usd REAL,
  termination_reason TEXT,
  error TEXT,
  waited_seconds REAL NOT NULL DEFAULT 0,
  wait_count INTEGER NOT NULL DEFAULT 0,
  check_status TEXT CHECK(check_status IN ('passed', 'failed', 'skipped', 'error')),
  check_exit_code INTEGER,
  check_duration_ms INTEGER,
  check_output TEXT,
  output_status TEXT CHECK(output_status IN ('ok', 'malformed', 'missing', 'not_applicable')),
  observation_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(variant_id, attempt)
);

-- 하네스 그래프에서 한 에이전트 호출을 노드로 기록해 반복·부모 관계를 추적한다.
CREATE TABLE IF NOT EXISTS experiment_run_plans (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK(stage IN ('screening', 'grid', 'confirmation')),
  repetitions INTEGER NOT NULL,
  baseline_commit TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'cancelled')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS experiment_run_plan_items (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES experiment_run_plans(id) ON DELETE CASCADE,
  variant_id TEXT NOT NULL REFERENCES experiment_variants(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  repetition INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'failed', 'skipped')),
  run_id TEXT REFERENCES experiment_runs(id) ON DELETE SET NULL,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(plan_id, ordinal)
);
CREATE INDEX IF NOT EXISTS idx_experiment_run_plan_items_plan ON experiment_run_plan_items(plan_id, ordinal);
CREATE TABLE IF NOT EXISTS experiment_nodes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES experiment_runs(id) ON DELETE CASCADE,
  parent_node_id TEXT REFERENCES experiment_nodes(id) ON DELETE SET NULL,
  role TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  provider TEXT CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  model TEXT,
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens_source TEXT CHECK(total_tokens_source IN ('reported', 'derived')),
  cost_usd REAL,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(run_id, ordinal, attempt)
);

-- 실행의 모든 관측과 상태 변화는 멱등 키를 가진 append-only 이벤트로 남긴다.
CREATE TABLE IF NOT EXISTS experiment_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES experiment_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(run_id, sequence),
  UNIQUE(run_id, idempotency_key)
);

-- run마다 가장 최근의 확정 노드 경계만 저장하고 더 오래된 순번으로 되돌아가지 않는다.
CREATE TABLE IF NOT EXISTS experiment_checkpoints (
  run_id TEXT PRIMARY KEY REFERENCES experiment_runs(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES experiment_nodes(id) ON DELETE SET NULL,
  event_sequence INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 파일·패치·보고서 등 실행 결과의 경로와 무결성 정보만 보존한다.
CREATE TABLE IF NOT EXISTS experiment_artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES experiment_runs(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES experiment_nodes(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 한 실험의 복수 run을 블라인드 루브릭이나 쌍대 방식으로 평가한 라운드다.
CREATE TABLE IF NOT EXISTS experiment_evaluations (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK(method IN ('deterministic', 'rubric', 'pairwise')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'partial', 'failed', 'cancelled')),
  rubric_json TEXT NOT NULL,
  blind_map_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT
);

-- 평가가 실행되기 전에도 대상 run과 블라인드 라벨·제시 순서를 조회할 수 있게 관계를 분리한다.
CREATE TABLE IF NOT EXISTS experiment_evaluation_subjects (
  evaluation_id TEXT NOT NULL REFERENCES experiment_evaluations(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES experiment_runs(id) ON DELETE CASCADE,
  blind_label TEXT NOT NULL,
  presentation_order INTEGER NOT NULL,
  PRIMARY KEY(evaluation_id, run_id),
  UNIQUE(evaluation_id, blind_label),
  UNIQUE(evaluation_id, presentation_order)
);

-- evaluator CLI 한 번의 상태·usage·비용을 판정 행과 분리해 pairwise 이중 계상을 막는다.
CREATE TABLE IF NOT EXISTS experiment_evaluation_calls (
  id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES experiment_evaluations(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  evaluator_label TEXT NOT NULL,
  evaluator_provider TEXT NOT NULL CHECK(evaluator_provider IN ('codex', 'claude', 'grok', 'antigravity')),
  evaluator_model TEXT,
  evaluator_family TEXT,
  evaluator_account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL,
  evaluator_cli_version TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens_source TEXT CHECK(total_tokens_source IN ('reported', 'derived')),
  cost_usd REAL,
  duration_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  UNIQUE(evaluation_id, idempotency_key)
);

-- 심사 에이전트 한 명의 구조화 점수·근거·비용을 다른 심사와 분리해 저장한다.
CREATE TABLE IF NOT EXISTS experiment_judgments (
  id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES experiment_evaluations(id) ON DELETE CASCADE,
  call_id TEXT REFERENCES experiment_evaluation_calls(id) ON DELETE CASCADE,
  idempotency_key TEXT,
  run_id TEXT NOT NULL REFERENCES experiment_runs(id) ON DELETE CASCADE,
  evaluator_label TEXT NOT NULL,
  evaluator_kind TEXT NOT NULL DEFAULT 'agent' CHECK(evaluator_kind IN ('agent', 'human', 'deterministic')),
  evaluator_provider TEXT CHECK(evaluator_provider IN ('codex', 'claude', 'grok', 'antigravity')),
  evaluator_model TEXT,
  evaluator_family TEXT,
  subject_provider TEXT CHECK(subject_provider IN ('codex', 'claude', 'grok', 'antigravity')),
  subject_model TEXT,
  subject_family TEXT,
  same_family INTEGER NOT NULL DEFAULT 0,
  blind_label TEXT,
  presentation_order INTEGER,
  score REAL,
  confidence REAL,
  rank INTEGER,
  result_json TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens_source TEXT CHECK(total_tokens_source IN ('reported', 'derived')),
  cost_usd REAL,
  duration_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 자동 평가와 독립된 사용자의 최종 채택·기각·보류 판단을 이력으로 남긴다.
CREATE TABLE IF NOT EXISTS experiment_human_verdicts (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  selected_variant_id TEXT REFERENCES experiment_variants(id) ON DELETE SET NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('accepted', 'rejected', 'deferred')),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 실험에서 검증한 설정을 실제 프로젝트 작업에서 선택할 수 있는 이름 있는 preset이다.
CREATE TABLE IF NOT EXISTS agent_presets (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  task_kind TEXT NOT NULL DEFAULT 'implementation' CHECK(task_kind IN ('analysis', 'implementation', 'high_risk', 'operations')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'active', 'archived')),
  active_version INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id, name)
);

-- 승격한 run 설정과 당시 비교 지표·출처를 불변 버전으로 보존해 활성 전환과 롤백을 지원한다.
CREATE TABLE IF NOT EXISTS agent_preset_versions (
  id TEXT PRIMARY KEY,
  preset_id TEXT NOT NULL REFERENCES agent_presets(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  config_snapshot_json TEXT NOT NULL,
  source_experiment_id TEXT REFERENCES experiments(id) ON DELETE SET NULL,
  source_variant_id TEXT REFERENCES experiment_variants(id) ON DELETE SET NULL,
  source_run_id TEXT REFERENCES experiment_runs(id) ON DELETE SET NULL,
  promotion_metrics_json TEXT NOT NULL DEFAULT '{}',
  compatibility_json TEXT NOT NULL DEFAULT '{}',
  validated_at TEXT,
  note TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(preset_id, version)
);

-- 일반 채팅 작업과 프롬프트 전달의 정본 원장. 공급자 JSONL과 중복되는 메시지 원문은 저장하지 않는다.
CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  profile_version_id TEXT REFERENCES agent_preset_versions(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'created' CHECK(state IN ('created', 'running', 'needs_input', 'verifying', 'completed', 'failed', 'cancelled', 'budget_exceeded')),
  state_reason TEXT,
  goal TEXT,
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  checkpoints_json TEXT NOT NULL DEFAULT '[]',
  next_action TEXT,
  budget_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 50 CHECK(priority BETWEEN 0 AND 100),
  last_verified_checkpoint TEXT,
  selected_provider TEXT CHECK(selected_provider IS NULL OR selected_provider IN ('codex', 'claude', 'grok', 'antigravity')),
  selected_account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS agent_task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(task_id, sequence),
  UNIQUE(task_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS task_routing_recommendations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'applied', 'rejected')),
  candidates_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  selected_provider TEXT,
  selected_account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at TEXT,
  UNIQUE(task_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS task_concurrency_limits (
  scope_type TEXT NOT NULL CHECK(scope_type IN ('project', 'provider', 'account')),
  scope_id TEXT NOT NULL,
  max_running INTEGER NOT NULL CHECK(max_running BETWEEN 1 AND 100),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS task_queue_entries (
  task_id TEXT PRIMARY KEY REFERENCES agent_tasks(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 100),
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued', 'admitted', 'released')),
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  account_id INTEGER NOT NULL REFERENCES agent_accounts(id) ON DELETE CASCADE,
  queued_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  admitted_at TEXT,
  released_at TEXT
);

-- 이미 받은 채팅 삭제 요청의 결과(#308). 늦게 다시 온 같은 요청이 되돌아온 채팅을 지우지 않게 한다.
CREATE TABLE IF NOT EXISTS chat_delete_requests (
  id TEXT PRIMARY KEY,
  accepted_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 채팅 옆 터미널(#313). 채팅마다 따로 쓴다(#332). 채팅을 지워도 켜진 터미널을 찾아 끝낼 수 있게 외래 키로 묶지 않는다.
CREATE TABLE IF NOT EXISTS chat_shells (
  id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  cwd TEXT NOT NULL,
  tmux_name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(chat_id, number)
);

-- 연결된 컴퓨터에서 돌리는 시험(#306). 명령은 관리자가 정하고, 실행마다 컴퓨터 하나를 적는다.
CREATE TABLE IF NOT EXISTS device_test_settings (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  commands_json TEXT NOT NULL,
  agent_allowed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS device_test_runs (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- 에이전트가 시작했으면 결과를 알려 줄 채팅
  notify_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  place TEXT NOT NULL,
  place_name TEXT NOT NULL,
  -- 아직 정하지 않았으면 NULL, 커밋이 없는 폴더면 빈 글
  commit_id TEXT,
  -- 멈추라고 했지만 그 컴퓨터가 아직 확인하지 않았으면 1
  stop_requested INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('sending', 'running', 'passed', 'failed', 'stopped')),
  report_json TEXT NOT NULL,
  offline_since TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_test_runs_project ON device_test_runs(project_id, created_at);

CREATE TABLE IF NOT EXISTS project_preview_targets (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  viewport_width INTEGER NOT NULL CHECK(viewport_width BETWEEN 320 AND 1920),
  viewport_height INTEGER NOT NULL CHECK(viewport_height BETWEEN 240 AND 1080),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS task_workbench_artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('preview_screenshot', 'visual_diff')),
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS task_visual_baselines (
  task_id TEXT PRIMARY KEY REFERENCES agent_tasks(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES task_workbench_artifacts(id) ON DELETE CASCADE,
  set_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS prompt_commands (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('web', 'schedule', 'delegation', 'system')),
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  delivery_content_hash TEXT,
  content_length INTEGER NOT NULL,
  replay_count INTEGER NOT NULL DEFAULT 0,
  last_replayed_at TEXT,
  state TEXT NOT NULL DEFAULT 'received' CHECK(state IN ('received', 'dispatching', 'delivered', 'queued', 'started', 'rejected', 'cancelled', 'delivery_unknown', 'reconciled_delivered', 'reconciled_failed')),
  last_error TEXT,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source, idempotency_key)
);

CREATE TABLE IF NOT EXISTS prompt_delivery_attempts (
  id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL REFERENCES prompt_commands(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  adapter TEXT NOT NULL,
  evidence_type TEXT,
  outcome TEXT NOT NULL CHECK(outcome IN ('attempting', 'delivered', 'queued', 'rejected', 'delivery_unknown')),
  baseline_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  UNIQUE(command_id, attempt)
);

-- 공급자 CLI 버전별로 실제 사용할 수 있는 구조화 신호와 TUI 폴백 이유를 보존한다.
CREATE TABLE IF NOT EXISTS provider_capability_snapshots (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  account_id INTEGER REFERENCES agent_accounts(id) ON DELETE CASCADE,
  cli_version TEXT,
  cli_version_key TEXT NOT NULL,
  transport TEXT NOT NULL CHECK(transport IN ('app_server', 'stream_json', 'hook_jsonl_tui', 'tui')),
  capabilities_json TEXT NOT NULL,
  fallback_reasons_json TEXT NOT NULL DEFAULT '[]',
  checked_at TEXT NOT NULL,
  UNIQUE(provider, cli_version_key, transport)
);

CREATE TABLE IF NOT EXISTS provider_event_observations (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  session_id TEXT,
  turn_id TEXT,
  type TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('provider_api', 'stream_json', 'hook', 'jsonl', 'tui')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Codex app-server의 읽기 결과와 기존 TUI projection을 병행 비교하는 shadow 관측치.
-- 메시지·도구 인자는 저장하지 않고 상태와 일치 여부만 남긴다.
CREATE TABLE IF NOT EXISTS provider_shadow_observations (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL,
  structured_status TEXT,
  structured_busy INTEGER CHECK(structured_busy IN (0, 1)),
  tui_status TEXT NOT NULL,
  tui_busy INTEGER NOT NULL CHECK(tui_busy IN (0, 1)),
  comparison TEXT NOT NULL CHECK(comparison IN ('match', 'mismatch', 'inconclusive', 'error')),
  latency_ms INTEGER NOT NULL,
  error_code TEXT,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- thread/turns/list(itemsView=notLoaded)에서 얻은 본문 없는 turn lifecycle 증거.
-- scan은 매 probe의 완전성·지연을, event는 같은 turn의 최초 start/terminal 상태만 보존한다.
CREATE TABLE IF NOT EXISTS provider_shadow_turn_scans (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  turns_seen INTEGER NOT NULL CHECK(turns_seen >= 0),
  started_seen INTEGER NOT NULL CHECK(started_seen >= 0),
  terminal_seen INTEGER NOT NULL CHECK(terminal_seen >= 0),
  paired_seen INTEGER NOT NULL CHECK(paired_seen >= 0),
  invalid_turns INTEGER NOT NULL CHECK(invalid_turns >= 0),
  issues_json TEXT NOT NULL DEFAULT '[]',
  latency_ms INTEGER NOT NULL CHECK(latency_ms >= 0),
  error_code TEXT,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS provider_shadow_turn_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('started', 'completed', 'failed', 'interrupted')),
  source_at TEXT NOT NULL,
  duration_ms INTEGER CHECK(duration_ms IS NULL OR duration_ms >= 0),
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider, chat_id, turn_id, event_type)
);

-- read-only shadow를 통과한 뒤 명시적 cohort/quota 안에서만 새 Codex 채팅을 app-server가 소유한다.
-- prompt 본문은 기존 Codex history를 정본으로 유지하고 여기에는 transport provenance와 ACK 식별자만 둔다.
CREATE TABLE IF NOT EXISTS codex_structured_transports (
  chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  cohort TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'assigned' CHECK(state IN (
    'assigned', 'connecting', 'active', 'turn_accepted', 'stopped', 'fallback_tui', 'delivery_unknown', 'error'
  )),
  thread_id TEXT,
  current_turn_id TEXT,
  last_command_id TEXT,
  fallback_reason TEXT,
  error_code TEXT,
  assigned_at TEXT NOT NULL,
  connected_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(thread_id)
);

CREATE TABLE IF NOT EXISTS codex_structured_delivery_receipts (
  command_id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  thread_id TEXT,
  turn_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('dispatching', 'accepted', 'completed', 'failed', 'interrupted', 'delivery_unknown')),
  accepted_at TEXT,
  terminal_at TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- provider_canary/update/rollout 계열 테이블은 #199에서 기능을 제거한 뒤 기존 기록 보존용으로만 남긴다(코드에서 읽거나 쓰지 않음).
CREATE TABLE IF NOT EXISTS provider_canary_runs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  suite_version TEXT NOT NULL,
  current_version TEXT,
  candidate_version TEXT NOT NULL,
  candidate_sha256 TEXT,
  reported_version TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'running', 'passed', 'failed', 'blocked')),
  current_capabilities_json TEXT NOT NULL,
  candidate_capabilities_json TEXT,
  capability_diff_json TEXT NOT NULL DEFAULT '[]',
  summary_json TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider, idempotency_key)
);

CREATE TABLE IF NOT EXISTS provider_canary_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES provider_canary_runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL CHECK(name IN ('login', 'new_session', 'resume', 'idle_input', 'follow_up', 'approval', 'interrupt', 'completion', 'rate_limit_sample', 'usage_read')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'running', 'passed', 'failed', 'blocked', 'skipped')),
  evidence_json TEXT NOT NULL DEFAULT '{}',
  duration_ms INTEGER,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(run_id, ordinal),
  UNIQUE(run_id, name)
);

CREATE TABLE IF NOT EXISTS provider_update_runs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  canary_run_id TEXT NOT NULL REFERENCES provider_canary_runs(id),
  idempotency_key TEXT NOT NULL,
  previous_version TEXT,
  candidate_version TEXT NOT NULL,
  installed_version TEXT,
  rollout_run_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'updating', 'applied', 'failed', 'rollback_required', 'rolling_back', 'rolled_back', 'rollback_failed')),
  session_invariant_hash TEXT NOT NULL,
  session_invariant_count INTEGER NOT NULL,
  backup_manifest_json TEXT NOT NULL DEFAULT '{}',
  rollback_idempotency_key TEXT,
  rolled_back_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  error_code TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider, idempotency_key)
);

CREATE TABLE IF NOT EXISTS provider_update_events (
  id TEXT PRIMARY KEY,
  update_run_id TEXT NOT NULL REFERENCES provider_update_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  state TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(update_run_id, sequence)
);

CREATE TABLE IF NOT EXISTS provider_rollout_runs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
  canary_run_id TEXT NOT NULL REFERENCES provider_canary_runs(id),
  idempotency_key TEXT NOT NULL,
  candidate_version TEXT NOT NULL,
  candidate_sha256 TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active', 'halted', 'promoted')),
  max_new_chats INTEGER NOT NULL CHECK(max_new_chats BETWEEN 1 AND 100),
  assigned_count INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decision_reason TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider, idempotency_key)
);

CREATE TABLE IF NOT EXISTS provider_rollout_chats (
  rollout_run_id TEXT NOT NULL REFERENCES provider_rollout_runs(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  failure_observed INTEGER NOT NULL DEFAULT 0 CHECK(failure_observed IN (0, 1)),
  PRIMARY KEY(rollout_run_id, chat_id),
  UNIQUE(chat_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_rollout_active ON provider_rollout_runs(provider) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  profile_version_id TEXT REFERENCES agent_preset_versions(id) ON DELETE SET NULL,
  source_run_id TEXT REFERENCES verification_runs(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'running', 'passed', 'failed', 'blocked')),
  trigger TEXT NOT NULL DEFAULT 'manual',
  commit_hash TEXT,
  diff_hash TEXT,
  pull_request_number INTEGER CHECK(pull_request_number IS NULL OR pull_request_number > 0),
  pull_request_head_sha TEXT,
  pull_request_checks_json TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approval_idempotency_key TEXT,
  approved_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(task_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS verification_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('static', 'focused_test', 'full_test', 'build', 'ui', 'contract', 'live', 'human_review')),
  command_json TEXT,
  cwd TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'running', 'passed', 'failed', 'blocked', 'timed_out')),
  exit_code INTEGER,
  duration_ms INTEGER,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(run_id, ordinal)
);

CREATE TABLE IF NOT EXISTS verification_artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES verification_runs(id) ON DELETE CASCADE,
  step_id TEXT REFERENCES verification_steps(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  redaction_status TEXT NOT NULL CHECK(redaction_status IN ('safe', 'blocked')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_chats_project ON chats(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_history_claims_chat ON chat_history_claims(chat_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_accounts_provider ON agent_accounts(provider, id);
CREATE INDEX IF NOT EXISTS idx_approvals_chat ON approvals(chat_id, status);
CREATE INDEX IF NOT EXISTS idx_context_snapshots_expiry ON context_snapshots(expires_at);
CREATE INDEX IF NOT EXISTS idx_delegations_target ON delegations(target_chat_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_delegation_questions_delegation ON delegation_questions(delegation_id, status);
CREATE INDEX IF NOT EXISTS idx_discussions_status ON discussions(status, reported_at);
CREATE INDEX IF NOT EXISTS idx_discussion_turns_delegation ON discussion_turns(delegation_id);
CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices(user_id, active);
CREATE INDEX IF NOT EXISTS idx_push_event_journal_created ON push_event_journal(created_at);
CREATE INDEX IF NOT EXISTS idx_mobile_trusted_devices_user ON mobile_trusted_devices(user_id, active);
CREATE INDEX IF NOT EXISTS idx_one_time_login_codes_expiry ON one_time_login_codes(expires_at);

CREATE INDEX IF NOT EXISTS idx_token_usage_events_occurred ON token_usage_events(occurred_at);
CREATE INDEX IF NOT EXISTS idx_token_usage_events_project ON token_usage_events(project_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_token_usage_events_chat ON token_usage_events(chat_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_experiments_project ON experiments(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiment_variants_experiment ON experiment_variants(experiment_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_experiment_runs_experiment ON experiment_runs(experiment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiment_runs_variant ON experiment_runs(variant_id, attempt DESC);
CREATE INDEX IF NOT EXISTS idx_experiment_nodes_run ON experiment_nodes(run_id, ordinal, attempt);
CREATE INDEX IF NOT EXISTS idx_experiment_events_run ON experiment_events(run_id, sequence);
CREATE INDEX IF NOT EXISTS idx_experiment_artifacts_run ON experiment_artifacts(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_experiment_evaluations_experiment ON experiment_evaluations(experiment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiment_evaluation_subjects_run ON experiment_evaluation_subjects(run_id, evaluation_id);
CREATE INDEX IF NOT EXISTS idx_experiment_evaluation_calls_evaluation ON experiment_evaluation_calls(evaluation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_experiment_judgments_evaluation ON experiment_judgments(evaluation_id, run_id);
CREATE INDEX IF NOT EXISTS idx_experiment_judgments_run ON experiment_judgments(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_presets_project ON agent_presets(project_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_preset_versions_preset ON agent_preset_versions(preset_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_chat ON agent_tasks(chat_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_task_events_task ON agent_task_events(task_id, sequence);
CREATE INDEX IF NOT EXISTS idx_task_routing_recommendations_task ON task_routing_recommendations(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_queue_priority ON task_queue_entries(state, priority DESC, queued_at);
CREATE INDEX IF NOT EXISTS idx_task_workbench_artifacts_task ON task_workbench_artifacts(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_remote_worker_hosts_status ON remote_worker_hosts(enabled, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_prompt_commands_chat ON prompt_commands(chat_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_prompt_commands_state ON prompt_commands(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_prompt_delivery_attempts_command ON prompt_delivery_attempts(command_id, attempt);
CREATE INDEX IF NOT EXISTS idx_provider_capability_snapshots_latest ON provider_capability_snapshots(provider, checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_event_observations_chat ON provider_event_observations(chat_id, sequence);
CREATE INDEX IF NOT EXISTS idx_provider_shadow_observations_window ON provider_shadow_observations(provider, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_shadow_observations_chat ON provider_shadow_observations(chat_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_shadow_turn_scans_window ON provider_shadow_turn_scans(provider, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_shadow_turn_events_chat ON provider_shadow_turn_events(chat_id, turn_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_codex_structured_transports_cohort ON codex_structured_transports(cohort, assigned_at);
CREATE INDEX IF NOT EXISTS idx_codex_structured_delivery_chat ON codex_structured_delivery_receipts(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_canary_runs_provider ON provider_canary_runs(provider, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_canary_steps_run ON provider_canary_steps(run_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_provider_update_runs_provider ON provider_update_runs(provider, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_update_events_run ON provider_update_events(update_run_id, sequence);
CREATE INDEX IF NOT EXISTS idx_verification_runs_task ON verification_runs(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_verification_steps_run ON verification_steps(run_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_verification_artifacts_run ON verification_artifacts(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_remote_worker_mappings_host ON remote_worker_project_mappings(host_id, project_id);
CREATE INDEX IF NOT EXISTS idx_remote_worker_dispatches_task ON remote_worker_dispatches(task_id, created_at DESC);
`;

// 배포 preflight가 DB를 열어 migration을 실행하지 않고도 현재 release가 기대하는 table/column과
// 운영 DB를 비교할 수 있게 CREATE TABLE 계약만 구조화한다. 제약·index는 startup migration과 전체 QA가
// 검증하고, preflight는 재시작 전에 schema 적용 필요 여부를 read-only로 드러내는 용도다.
export function expectedDatabaseShape(): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const tablePattern = /CREATE TABLE IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*?)\n\);/g;
  for (const match of schema.matchAll(tablePattern)) {
    const columns: string[] = [];
    for (const line of match[2]!.split("\n")) {
      const token = line.match(/^\s{2}([A-Za-z_][A-Za-z0-9_]*)\s+/)?.[1];
      if (token && !["PRIMARY", "UNIQUE", "FOREIGN", "CHECK", "CONSTRAINT"].includes(token.toUpperCase())) columns.push(token);
    }
    result[match[1]!] = columns;
  }
  return result;
}

// 프로젝트가 함께 쓰던 터미널을 연 채팅에 붙인다. 연 채팅을 모르면 그 프로젝트에서 마지막으로 쓴 채팅에 붙인다(#332).
// 채팅이 하나도 없으면 없는 채팅 번호로 남겨, 지운 채팅의 터미널처럼 정리(sweep)가 실행 중인 것까지 끝내게 한다.
function moveProjectShells(database: AppDatabase): void {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_shells'").get()) return;
  database.transaction(() => {
    database.exec(`INSERT OR IGNORE INTO chat_shells(id, chat_id, number, cwd, tmux_name, created_at)
      SELECT id, chat_id, number, cwd, tmux_name, created_at FROM (
        SELECT s.*, COALESCE(
          (SELECT c.id FROM audit_logs a JOIN chats c ON c.id = CAST(a.target_id AS INTEGER) AND c.project_id = s.project_id
            WHERE a.action = 'shell.open' AND json_valid(a.details) AND json_extract(a.details, '$.number') = s.number ORDER BY a.id DESC LIMIT 1),
          (SELECT id FROM chats WHERE project_id = s.project_id ORDER BY updated_at DESC, id DESC LIMIT 1), -s.project_id) AS chat_id
        FROM project_shells s)`);
    database.exec("DROP TABLE project_shells");
  })();
}

// SQLite 연결을 열고 필요한 스키마를 생성한다.
export function openDatabase(config: AppConfig): AppDatabase {
  const database = new Database(path.join(config.dataDir, "web-agent-manager.sqlite"));
  database.pragma("busy_timeout = 5000");
  database.exec(schema);
  moveProjectShells(database);
  const usageColumns = database.prepare("PRAGMA table_info(usage_status)").all() as Array<{ name: string }>;
  const evaluationColumns = database.prepare("PRAGMA table_info(experiment_evaluations)").all() as Array<{ name: string }>;
  const judgmentColumns = database.prepare("PRAGMA table_info(experiment_judgments)").all() as Array<{ name: string }>;
  const userColumns = database.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  const sessionColumns = database.prepare("PRAGMA table_info(web_sessions)").all() as Array<{ name: string }>;
  if (!sessionColumns.some((column) => column.name === "mobile_trusted_device_id")) {
    database.exec("ALTER TABLE web_sessions ADD COLUMN mobile_trusted_device_id TEXT REFERENCES mobile_trusted_devices(id) ON DELETE SET NULL");
  }
  if (!sessionColumns.some((column) => column.name === "network_access_allowed")) {
    database.exec("ALTER TABLE web_sessions ADD COLUMN network_access_allowed INTEGER NOT NULL DEFAULT 1 CHECK(network_access_allowed IN (0, 1))");
  }
  if (!sessionColumns.some((column) => column.name === "last_seen_at")) {
    database.exec("ALTER TABLE web_sessions ADD COLUMN last_seen_at TEXT");
    database.exec("UPDATE web_sessions SET last_seen_at = created_at WHERE last_seen_at IS NULL");
  }
  const mobileDeviceColumns = database.prepare("PRAGMA table_info(mobile_trusted_devices)").all() as Array<{ name: string }>;
  if (!mobileDeviceColumns.some((column) => column.name === "biometric_public_key")) {
    database.exec("ALTER TABLE mobile_trusted_devices ADD COLUMN biometric_public_key TEXT");
  }
  if (!sessionColumns.some((column) => column.name === "reauthenticated_at")) {
    database.exec("ALTER TABLE web_sessions ADD COLUMN reauthenticated_at TEXT");
    database.exec("UPDATE web_sessions SET reauthenticated_at = created_at WHERE reauthenticated_at IS NULL");
  }
  database.exec("CREATE INDEX IF NOT EXISTS idx_web_sessions_user_last_seen ON web_sessions(user_id, last_seen_at DESC)");
  const userSecurityColumns = database.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!userSecurityColumns.some((column) => column.name === "password_changed_at")) {
    database.exec("ALTER TABLE users ADD COLUMN password_changed_at TEXT");
  }
  const slackColumns = database.prepare("PRAGMA table_info(slack_settings)").all() as Array<{ name: string }>;
  if (!slackColumns.some((column) => column.name === "bot_token_vault_id")) {
    database.exec("ALTER TABLE slack_settings ADD COLUMN bot_token_vault_id TEXT REFERENCES credential_vault_entries(id) ON DELETE SET NULL");
  }
  const remoteWorkerColumns = database.prepare("PRAGMA table_info(remote_worker_hosts)").all() as Array<{ name: string }>;
  if (!remoteWorkerColumns.some((column) => column.name === "workspace_root")) {
    database.exec("ALTER TABLE remote_worker_hosts ADD COLUMN workspace_root TEXT");
  }
  const federationNodeColumns = database.prepare("PRAGMA table_info(federation_nodes)").all() as Array<{ name: string }>;
  for (const column of ["tunnel_key_credential_id", "tunnel_token_hash"]) {
    if (!federationNodeColumns.some((item) => item.name === column)) database.exec(`ALTER TABLE federation_nodes ADD COLUMN ${column} TEXT`);
  }
  for (const table of ["federation_nodes", "federation_agent_tokens"]) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "access")) database.exec(`ALTER TABLE ${table} ADD COLUMN access TEXT NOT NULL DEFAULT 'full' CHECK(access IN ('full', 'view'))`);
  }
  if (!federationNodeColumns.some((column) => column.name === "settings_mode")) {
    database.exec("ALTER TABLE federation_nodes ADD COLUMN settings_mode TEXT NOT NULL DEFAULT 'independent' CHECK(settings_mode IN ('follow', 'independent'))");
  }
  database.exec("CREATE INDEX IF NOT EXISTS idx_credential_vault_leases_expiry ON credential_vault_leases(expires_at)");
  // 연결된 컴퓨터에 요청할 때마다 하루 지난 줄을 지운다. 색인이 없으면 그때마다 모든 줄을 읽어 서버가 멈춘다(#382).
  database.exec("CREATE INDEX IF NOT EXISTS idx_credential_vault_leases_created ON credential_vault_leases(created_at)");
  database.exec("CREATE INDEX IF NOT EXISTS idx_credential_vault_mcp_project ON credential_vault_mcp_bindings(project_id, provider)");
  const mobileLoginChallengeColumns = database.prepare("PRAGMA table_info(mobile_trust_login_challenges)").all() as Array<{ name: string }>;
  if (!mobileLoginChallengeColumns.some((column) => column.name === "origin")) {
    database.exec("ALTER TABLE mobile_trust_login_challenges ADD COLUMN origin TEXT NOT NULL DEFAULT ''");
  }
  if (!userColumns.some((column) => column.name === "last_project_id")) {
    database.exec("ALTER TABLE users ADD COLUMN last_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL");
  }
  if (!userColumns.some((column) => column.name === "access_scope")) {
    database.exec("ALTER TABLE users ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'standard' CHECK(access_scope IN ('standard', 'test_only'))");
  }
  if (!userColumns.some((column) => column.name === "last_chat_id")) {
    database.exec("ALTER TABLE users ADD COLUMN last_chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL");
  }
  const promptScheduleColumns = database.prepare("PRAGMA table_info(prompt_schedules)").all() as Array<{ name: string }>;
  if (!promptScheduleColumns.some((column) => column.name === "run_date")) {
    database.exec("ALTER TABLE prompt_schedules ADD COLUMN run_date TEXT");
  }
  for (const [column, type] of [["weekdays", "TEXT"], ["interval_minutes", "INTEGER"], ["next_run_at", "TEXT"]]) {
    if (!promptScheduleColumns.some((item) => item.name === column)) database.exec(`ALTER TABLE prompt_schedules ADD COLUMN ${column} ${type}`);
  }
  if (!userColumns.some((column) => column.name === "chat_view_mode")) {
    database.exec("ALTER TABLE users ADD COLUMN chat_view_mode TEXT NOT NULL DEFAULT 'chat' CHECK(chat_view_mode IN ('chat', 'terminal'))");
  }
  if (!userColumns.some((column) => column.name === "temporary_expires_at")) {
    database.exec("ALTER TABLE users ADD COLUMN temporary_expires_at TEXT");
  }
  if (!userColumns.some((column) => column.name === "created_by")) {
    database.exec("ALTER TABLE users ADD COLUMN created_by INTEGER REFERENCES users(id) ON DELETE SET NULL");
  }
  if (!usageColumns.some((column) => column.name === "details_json")) {
    database.exec("ALTER TABLE usage_status ADD COLUMN details_json TEXT");
  }
  if (!evaluationColumns.some((column) => column.name === "error")) {
    database.exec("ALTER TABLE experiment_evaluations ADD COLUMN error TEXT");
  }
  if (!judgmentColumns.some((column) => column.name === "call_id")) {
    database.exec("ALTER TABLE experiment_judgments ADD COLUMN call_id TEXT REFERENCES experiment_evaluation_calls(id) ON DELETE CASCADE");
  }
  if (!judgmentColumns.some((column) => column.name === "idempotency_key")) {
    database.exec("ALTER TABLE experiment_judgments ADD COLUMN idempotency_key TEXT");
  }
  const runColumns = database.prepare("PRAGMA table_info(experiment_runs)").all() as Array<{ name: string }>;
  if (!runColumns.some((column) => column.name === "waited_seconds")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN waited_seconds REAL NOT NULL DEFAULT 0");
  }
  if (!runColumns.some((column) => column.name === "wait_count")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN wait_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!runColumns.some((column) => column.name === "check_status")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN check_status TEXT CHECK(check_status IN ('passed', 'failed', 'skipped', 'error'))");
    database.exec("ALTER TABLE experiment_runs ADD COLUMN check_exit_code INTEGER");
    database.exec("ALTER TABLE experiment_runs ADD COLUMN check_duration_ms INTEGER");
    database.exec("ALTER TABLE experiment_runs ADD COLUMN check_output TEXT");
  }
  if (!runColumns.some((column) => column.name === "output_status")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN output_status TEXT CHECK(output_status IN ('ok', 'malformed', 'missing', 'not_applicable'))");
  }
  if (!runColumns.some((column) => column.name === "observation_json")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN observation_json TEXT NOT NULL DEFAULT '{}'");
  }
  const experimentColumns = database.prepare("PRAGMA table_info(experiments)").all() as Array<{ name: string }>;
  if (!experimentColumns.some((column) => column.name === "task_kind")) {
    database.exec("ALTER TABLE experiments ADD COLUMN task_kind TEXT CHECK(task_kind IN ('maintenance', 'greenfield', 'feature', 'security'))");
  }
  if (!experimentColumns.some((column) => column.name === "suite_id")) {
    database.exec("ALTER TABLE experiments ADD COLUMN suite_id TEXT REFERENCES experiment_suites(id) ON DELETE SET NULL");
  }
  if (!experimentColumns.some((column) => column.name === "fixture_id")) {
    database.exec("ALTER TABLE experiments ADD COLUMN fixture_id TEXT REFERENCES experiment_fixtures(id) ON DELETE SET NULL");
  }
  if (!experimentColumns.some((column) => column.name === "output_contract")) {
    database.exec("ALTER TABLE experiments ADD COLUMN output_contract TEXT NOT NULL DEFAULT 'code_change' CHECK(output_contract IN ('code_change', 'finding_report'))");
  }
  const fixtureColumns = database.prepare("PRAGMA table_info(experiment_fixtures)").all() as Array<{ name: string }>;
  if (!fixtureColumns.some((column) => column.name === "review_target_json")) {
    database.exec("ALTER TABLE experiment_fixtures ADD COLUMN review_target_json TEXT");
  }
  if (!fixtureColumns.some((column) => column.name === "finding_taxonomy")) {
    database.exec("ALTER TABLE experiment_fixtures ADD COLUMN finding_taxonomy TEXT");
  }
  if (!fixtureColumns.some((column) => column.name === "ground_truth_json")) {
    database.exec("ALTER TABLE experiment_fixtures ADD COLUMN ground_truth_json TEXT");
  }
  const planColumns = database.prepare("PRAGMA table_info(experiment_run_plans)").all() as Array<{ name: string }>;
  if (planColumns.length && !planColumns.some((column) => column.name === "baseline_commit")) {
    database.exec("ALTER TABLE experiment_run_plans ADD COLUMN baseline_commit TEXT");
  }
  const presetChatColumns = database.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>;
  const presetColumns = database.prepare("PRAGMA table_info(agent_presets)").all() as Array<{ name: string }>;
  if (!presetColumns.some((column) => column.name === "task_kind")) {
    database.exec("ALTER TABLE agent_presets ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'implementation' CHECK(task_kind IN ('analysis', 'implementation', 'high_risk', 'operations'))");
  }
  const verificationRunColumns = database.prepare("PRAGMA table_info(verification_runs)").all() as Array<{ name: string }>;
  if (!verificationRunColumns.some((column) => column.name === "commit_hash")) {
    database.exec("ALTER TABLE verification_runs ADD COLUMN commit_hash TEXT");
  }
  if (!verificationRunColumns.some((column) => column.name === "approved_by")) {
    database.exec("ALTER TABLE verification_runs ADD COLUMN approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL");
    database.exec("ALTER TABLE verification_runs ADD COLUMN approval_idempotency_key TEXT");
    database.exec("ALTER TABLE verification_runs ADD COLUMN approved_at TEXT");
  }
  if (!verificationRunColumns.some((column) => column.name === "source_run_id")) {
    database.exec("ALTER TABLE verification_runs ADD COLUMN source_run_id TEXT REFERENCES verification_runs(id) ON DELETE SET NULL");
  }
  if (!verificationRunColumns.some((column) => column.name === "pull_request_number")) {
    database.exec("ALTER TABLE verification_runs ADD COLUMN pull_request_number INTEGER CHECK(pull_request_number IS NULL OR pull_request_number > 0)");
  }
  if (!verificationRunColumns.some((column) => column.name === "pull_request_head_sha")) {
    database.exec("ALTER TABLE verification_runs ADD COLUMN pull_request_head_sha TEXT");
  }
  if (!verificationRunColumns.some((column) => column.name === "pull_request_checks_json")) {
    database.exec("ALTER TABLE verification_runs ADD COLUMN pull_request_checks_json TEXT");
  }
  const providerUpdateColumns = database.prepare("PRAGMA table_info(provider_update_runs)").all() as Array<{ name: string }>;
  if (!providerUpdateColumns.some((column) => column.name === "rollback_idempotency_key")) {
    database.exec("ALTER TABLE provider_update_runs ADD COLUMN rollback_idempotency_key TEXT");
    database.exec("ALTER TABLE provider_update_runs ADD COLUMN rolled_back_by INTEGER REFERENCES users(id) ON DELETE SET NULL");
  }
  if (!providerUpdateColumns.some((column) => column.name === "rollout_run_id")) {
    database.exec("ALTER TABLE provider_update_runs ADD COLUMN rollout_run_id TEXT");
  }
  const providerCanaryColumns = database.prepare("PRAGMA table_info(provider_canary_runs)").all() as Array<{ name: string }>;
  if (!providerCanaryColumns.some((column) => column.name === "candidate_sha256")) {
    database.exec("ALTER TABLE provider_canary_runs ADD COLUMN candidate_sha256 TEXT");
  }
  if (!presetChatColumns.some((column) => column.name === "preset_version_id")) {
    database.exec("ALTER TABLE chats ADD COLUMN preset_version_id TEXT REFERENCES agent_preset_versions(id) ON DELETE SET NULL");
    database.exec("ALTER TABLE chats ADD COLUMN preset_config_json TEXT");
  }
  if (!presetChatColumns.some((column) => column.name === "caller_ref_hash")) {
    database.exec("ALTER TABLE chats ADD COLUMN caller_ref_hash TEXT");
  }
  const taskColumns = database.prepare("PRAGMA table_info(agent_tasks)").all() as Array<{ name: string }>;
  if (!taskColumns.some((column) => column.name === "acceptance_criteria_json")) {
    database.exec("ALTER TABLE agent_tasks ADD COLUMN acceptance_criteria_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!taskColumns.some((column) => column.name === "checkpoints_json")) {
    database.exec("ALTER TABLE agent_tasks ADD COLUMN checkpoints_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!taskColumns.some((column) => column.name === "next_action")) {
    database.exec("ALTER TABLE agent_tasks ADD COLUMN next_action TEXT");
  }
  if (!taskColumns.some((column) => column.name === "priority")) {
    database.exec("ALTER TABLE agent_tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 50 CHECK(priority BETWEEN 0 AND 100)");
  }
  if (!taskColumns.some((column) => column.name === "last_verified_checkpoint")) {
    database.exec("ALTER TABLE agent_tasks ADD COLUMN last_verified_checkpoint TEXT");
  }
  if (!taskColumns.some((column) => column.name === "selected_provider")) {
    database.exec("ALTER TABLE agent_tasks ADD COLUMN selected_provider TEXT CHECK(selected_provider IS NULL OR selected_provider IN ('codex', 'claude', 'grok', 'antigravity'))");
  }
  if (!taskColumns.some((column) => column.name === "selected_account_id")) {
    database.exec("ALTER TABLE agent_tasks ADD COLUMN selected_account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL");
  }
  migrateWorkbenchArtifactKinds(database);
  database.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_experiment_judgments_idempotency ON experiment_judgments(evaluation_id, idempotency_key) WHERE idempotency_key IS NOT NULL");
  const promptCommandColumns = database.prepare("PRAGMA table_info(prompt_commands)").all() as Array<{ name: string }>;
  if (promptCommandColumns.length && !promptCommandColumns.some((column) => column.name === "replay_count")) {
    database.exec("ALTER TABLE prompt_commands ADD COLUMN replay_count INTEGER NOT NULL DEFAULT 0");
  }
  if (promptCommandColumns.length && !promptCommandColumns.some((column) => column.name === "last_replayed_at")) {
    database.exec("ALTER TABLE prompt_commands ADD COLUMN last_replayed_at TEXT");
  }
  if (promptCommandColumns.length && !promptCommandColumns.some((column) => column.name === "delivery_content_hash")) {
    database.exec("ALTER TABLE prompt_commands ADD COLUMN delivery_content_hash TEXT");
  }
  // 초기 구현은 마지막 전송 시각만 저장해 실제 초기화 창보다 늦게 다음 단답을 보낼 수 있었다.
  // 기존 설치에서는 관리자가 켜기 전까지 수동 승인을 유지한다.
  if (!database.prepare("SELECT 1 FROM pragma_table_info('cli_prompt_automation_settings') WHERE name = 'auto_approve'").get()) {
    database.exec("ALTER TABLE cli_prompt_automation_settings ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0");
  }
  if (!database.prepare("SELECT 1 FROM pragma_table_info('cli_prompt_automation_settings') WHERE name = 'browser_auto'").get()) {
    database.exec("ALTER TABLE cli_prompt_automation_settings ADD COLUMN browser_auto INTEGER NOT NULL DEFAULT 0");
  }
  if (!database.prepare("SELECT 1 FROM pragma_table_info('cli_prompt_automation_settings') WHERE name = 'browser_sites'").get()) {
    database.exec("ALTER TABLE cli_prompt_automation_settings ADD COLUMN browser_sites INTEGER NOT NULL DEFAULT 0");
  }
  if (!database.prepare("SELECT 1 FROM pragma_table_info('cli_prompt_automation_settings') WHERE name = 'phone_auto'").get()) {
    database.exec("ALTER TABLE cli_prompt_automation_settings ADD COLUMN phone_auto INTEGER NOT NULL DEFAULT 0");
  }
  // 작업 폴더 밖 접근은 처음부터 묻는다(#268).
  if (!database.prepare("SELECT 1 FROM pragma_table_info('cli_prompt_automation_settings') WHERE name = 'ask_outside'").get()) {
    database.exec("ALTER TABLE cli_prompt_automation_settings ADD COLUMN ask_outside INTEGER NOT NULL DEFAULT 1");
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_allowed_folders (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (chat_id, path)
    );
    -- 컴퓨터 명령과 터미널 입력의 계속 허용(#387). 번호는 다시 쓰지 않아, 거뒀다가 다시 허용한 것을 앞의 것과 구별한다.
    CREATE TABLE IF NOT EXISTS chat_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (chat_id, kind, target)
    );
    -- 다른 컴퓨터에 보냈으나 아직 결과를 전하지 못한 명령(#387). 서버를 다시 켜도 같은 명령을 되풀이하지 않게 한다.
    CREATE TABLE IF NOT EXISTS computer_runs (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      signature TEXT NOT NULL,
      -- 실행마다 다른 번호. 뒤에 새로 실행한 같은 명령의 기록을 앞의 요청이 지우지 않게 한다.
      run TEXT NOT NULL,
      ran_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, signature)
    );
    CREATE TABLE IF NOT EXISTS chat_moves (
      chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      from_path TEXT NOT NULL,
      to_path TEXT NOT NULL,
      by_agent INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'done', 'failed')),
      error TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const keepaliveColumns = database.prepare("PRAGMA table_info(usage_keepalive_prompts)").all() as Array<{ name: string }>;
  if (!keepaliveColumns.some((column) => column.name === "window_key")) {
    database.exec("ALTER TABLE usage_keepalive_prompts ADD COLUMN window_key TEXT");
  }
  const chatColumns = database.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>;
  if (!chatColumns.some((column) => column.name === "model")) {
    database.exec("ALTER TABLE chats ADD COLUMN model TEXT");
  }
  // "작업중" 여부를 클라이언트가 웹소켓 이벤트만으로 추측(놓치면 영영 안 풀리거나, 다시 시작 전 상태를
  // 완료로 오판)하지 않도록 서버가 채팅별로 직접 관리해 /chats 목록에 실제 값을 내려준다.
  if (!chatColumns.some((column) => column.name === "busy")) {
    database.exec("ALTER TABLE chats ADD COLUMN busy INTEGER NOT NULL DEFAULT 0");
  }
  // WAM이 끈 상태인 대화를 다른 앱(Claude·Codex 앱, 터미널)이 작업 중인지. 화면 표시에만 쓴다(#151).
  if (!chatColumns.some((column) => column.name === "external_busy")) {
    database.exec("ALTER TABLE chats ADD COLUMN external_busy INTEGER NOT NULL DEFAULT 0");
  }
  // 다른 앱에서 답변이 끝난 시각. WAM에서 켜면 지운다(#197).
  if (!chatColumns.some((column) => column.name === "external_done_at")) {
    database.exec("ALTER TABLE chats ADD COLUMN external_done_at TEXT");
  }
  // 끊긴 동안의 글을 찾을 때 개인 대화인지 확인한다.
  if (!(database.prepare("PRAGMA table_info(messenger_events)").all() as Array<{ name: string }>).some((column) => column.name === "direct")) {
    database.exec("ALTER TABLE messenger_events ADD COLUMN direct INTEGER NOT NULL DEFAULT 0");
  }
  // 연결된 컴퓨터의 알림도 제목과 내용을 앱 푸시로 전한다(#152).
  const pushEventColumns = database.prepare("PRAGMA table_info(push_event_journal)").all() as Array<{ name: string }>;
  for (const [name, type] of [["title", "TEXT"], ["body", "TEXT"], ["chat_id", "INTEGER"], ["shared_id", "TEXT"]]) {
    if (!pushEventColumns.some((column) => column.name === name)) database.exec(`ALTER TABLE push_event_journal ADD COLUMN ${name} ${type}`);
  }
  // CLI가 실제 user turn을 기록하기 전에도 웹에서 보낸 질문은 사용자 활동이다. updated_at은 서버
  // 재부착·상태 변경에도 갱신되므로 유휴 종료 기준과 분리해 사람의 전송 시각만 따로 보존한다.
  if (!chatColumns.some((column) => column.name === "last_user_activity_at")) {
    database.exec("ALTER TABLE chats ADD COLUMN last_user_activity_at TEXT");
  }
  // 기록에 남은 마지막 메시지의 시각. 채팅 목록을 최근 대화 순서로 보여주는 데 쓴다(#329).
  if (!chatColumns.some((column) => column.name === "conversation_at")) {
    database.exec("ALTER TABLE chats ADD COLUMN conversation_at TEXT");
  }
  // Claude 하단 상태줄에서 감지한 현재 권한 모드 문구("auto mode on" 등)를 그대로 저장한다.
  if (!chatColumns.some((column) => column.name === "permission_mode")) {
    database.exec("ALTER TABLE chats ADD COLUMN permission_mode TEXT");
  }
  // 제목을 사람이 /rename 등으로 직접 바꿨는지(manual) 표시한다. NULL(기존 행 전부 포함)은 자동 파생을
  // 뜻해, history-sync가 공급자 쪽 더 나은 제목(CLI 표시 이름·aiTitle)이 생기면 계속 갱신해도 안전하다.
  // manual이면 history-sync가 절대 덮어쓰지 않는다.
  if (!chatColumns.some((column) => column.name === "title_source")) {
    database.exec("ALTER TABLE chats ADD COLUMN title_source TEXT");
  }
  // 채팅이 공유 checkout 또는 전용·외부 worktree 중 어디서 실행되는지 서버 재시작 뒤에도 복원한다.
  if (!chatColumns.some((column) => column.name === "git_branch")) {
    database.exec("ALTER TABLE chats ADD COLUMN git_branch TEXT");
  }
  if (!chatColumns.some((column) => column.name === "worktree_path")) {
    database.exec("ALTER TABLE chats ADD COLUMN worktree_path TEXT");
  }
  if (!chatColumns.some((column) => column.name === "workspace_validation_status")) {
    database.exec("ALTER TABLE chats ADD COLUMN workspace_validation_status TEXT CHECK(workspace_validation_status IN ('valid', 'needs_review'))");
  }
  if (!chatColumns.some((column) => column.name === "workspace_validation_json")) {
    database.exec("ALTER TABLE chats ADD COLUMN workspace_validation_json TEXT");
  }
  // 위임으로 자동 생성된 채팅만 목록에서 숨긴다. 기존 행은 전부 사용자가 만든 것으로 본다.
  if (!chatColumns.some((column) => column.name === "origin")) {
    database.exec("ALTER TABLE chats ADD COLUMN origin TEXT NOT NULL DEFAULT 'user' CHECK(origin IN ('user', 'delegation'))");
  }
  // 삭제를 요청한 채팅은 delete_requested_at으로 바로 숨기고, 서버가 뒤에서 백업·정리를 마친 뒤 행을 지운다(#112).
  for (const [name, type] of [["delete_requested_at", "TEXT"], ["delete_backup", "INTEGER"], ["delete_requested_by", "INTEGER"], ["delete_error", "TEXT"], ["delete_selection", "TEXT"], ["task_folder", "TEXT"]]) {
    if (!chatColumns.some((column) => column.name === name)) database.exec(`ALTER TABLE chats ADD COLUMN ${name} ${type}`);
  }
  // 위임받을 때 WAM이 만들어 준 작업 폴더. 나중에 다른 폴더를 붙여도 바뀌지 않아, 지금 쓰는 폴더가 그것인지 견줄 수 있다(#170).
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS remember_task_folder AFTER INSERT ON chats WHEN NEW.origin = 'delegation' AND NEW.worktree_path IS NOT NULL
    BEGIN
      UPDATE chats SET task_folder = NEW.worktree_path WHERE id = NEW.id;
    END;
  `);
  // 채팅이 사라져도 잠긴 사본의 정리는 이어 가도록 백업 번호만 남긴다(#402).
  database.exec("CREATE TABLE IF NOT EXISTS pending_auto_backup_cleanup (backup_id TEXT PRIMARY KEY)");
  // 채팅마다 켜고 끄는 오케스트레이션(#170). 켠 사실은 에이전트에게 한 번만 알린다.
  for (const [name, type] of [["orchestration_enabled", "INTEGER NOT NULL DEFAULT 0"], ["orchestration_notified_at", "TEXT"], ["allow_outside", "INTEGER NOT NULL DEFAULT 0"],
    // 이 채팅의 AI가 브라우저에서 결제까지 묻지 않고 한다(#346).
    ["browser_auto", "INTEGER NOT NULL DEFAULT 0"],
    // 사이트 조작만 묻지 않고 한다. 결제는 묻는다(#394).
    ["browser_sites", "INTEGER NOT NULL DEFAULT 0"],
    // 이 채팅의 AI가 휴대폰에서 결제까지 묻지 않고 한다(#372).
    ["phone_auto", "INTEGER NOT NULL DEFAULT 0"],
    // 사용자가 휴대폰 조작을 멈춘 때와, 마지막으로 나간 사용자의 글을 쓴 때(밀리초). 멈춘 뒤에 쓴 글이 나가면 이어서 한다.
    ["phone_stopped_at", "INTEGER NOT NULL DEFAULT 0"], ["user_wrote_at", "INTEGER NOT NULL DEFAULT 0"],
    // 브라우저를 열 연결된 컴퓨터(#396). 비어 있으면 이 컴퓨터다. 연결을 해제해도 비우지 않아 말없이 바뀌지 않는다.
    ["browser_node", "TEXT"],
    // 이 채팅에서 따로 정한 리뷰 모델(#316). 비어 있으면 설정을 따른다.
    ["review_models", "TEXT"],
    // last_error에 값이 끼었을 때의 틀과 값(#280).
    ["last_error_text", "TEXT"]]) {
    if (!chatColumns.some((column) => column.name === name)) database.exec(`ALTER TABLE chats ADD COLUMN ${name} ${type}`);
  }
  if (!(database.prepare("PRAGMA table_info(pr_watches)").all() as Array<{ name: string }>).some((column) => column.name === "bots")) {
    database.exec("ALTER TABLE pr_watches ADD COLUMN bots TEXT");
  }
  if (!(database.prepare("PRAGMA table_info(remote_delegations)").all() as Array<{ name: string }>).some((column) => column.name === "attention")) {
    database.exec("ALTER TABLE remote_delegations ADD COLUMN attention TEXT");
  }
  if (!(database.prepare("PRAGMA table_info(remote_delegations)").all() as Array<{ name: string }>).some((column) => column.name === "stop_requested_at")) {
    database.exec("ALTER TABLE remote_delegations ADD COLUMN stop_requested_at TEXT");
  }
  const waitColumns = database.prepare("PRAGMA table_info(rate_limit_waits)").all() as Array<{ name: string }>;
  if (!waitColumns.some((column) => column.name === "resume_after")) {
    database.exec("ALTER TABLE rate_limit_waits ADD COLUMN resume_after TEXT");
  }
  const delegationColumns = database.prepare("PRAGMA table_info(delegations)").all() as Array<{ name: string }>;
  if (!delegationColumns.some((column) => column.name === "parent_delegation_id")) {
    database.exec("ALTER TABLE delegations ADD COLUMN parent_delegation_id TEXT");
  }
  if (!delegationColumns.some((column) => column.name === "depth")) {
    database.exec("ALTER TABLE delegations ADD COLUMN depth INTEGER NOT NULL DEFAULT 0");
  }
  if (!delegationColumns.some((column) => column.name === "baseline_message_count")) {
    database.exec("ALTER TABLE delegations ADD COLUMN baseline_message_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!delegationColumns.some((column) => column.name === "result_json")) {
    database.exec("ALTER TABLE delegations ADD COLUMN result_json TEXT");
  }
  if (!delegationColumns.some((column) => column.name === "completed_at")) {
    database.exec("ALTER TABLE delegations ADD COLUMN completed_at TEXT");
  }
  if (!delegationColumns.some((column) => column.name === "external_parent")) {
    database.exec("ALTER TABLE delegations ADD COLUMN external_parent TEXT");
  }
  // 리뷰 모델의 한도가 끝나 멈춘 위임. 이 시각까지 그 계정의 그 모델을 다시 고르지 않는다(#316).
  if (!delegationColumns.some((column) => column.name === "limited_until")) {
    database.exec("ALTER TABLE delegations ADD COLUMN limited_until TEXT");
  }
  // 한도로 멈춘 턴이 끝난 때와, 지금까지 알게 된 풀리는 시각(JSON). 언제까지 기다릴지 정하는 데 쓴다(#316).
  if (!delegationColumns.some((column) => column.name === "limit_state")) {
    database.exec("ALTER TABLE delegations ADD COLUMN limit_state TEXT");
  }
  // 사용자가 정한 리뷰 모델로 맡긴 위임인지. 다른 컴퓨터에서 받은 위임은 고른 기록(route_json)이 없어 따로 둔다(#316).
  if (!delegationColumns.some((column) => column.name === "reviewer")) {
    database.exec("ALTER TABLE delegations ADD COLUMN reviewer INTEGER NOT NULL DEFAULT 0");
  }
  // 채팅마다 하나뿐이던 한도 시각과, 위임을 전달하기 직전의 턴 끝을 turn_results로 옮긴다(#400). 옮긴 끝은 질문을 모르므로 새 요청의 끝으로 읽히지 않는다.
  const noteResults = (outcome: "'answer'" | "NULL", from: string): void => {
    database.exec(`INSERT OR IGNORE INTO turn_results(chat_id, ended_at, outcome, state, seen_at, notice)
      SELECT chat_id, at, ${outcome}, COALESCE(${outcome}, 'limit'), at, 'none' FROM (${from}) WHERE at IS NOT NULL`);
  };
  if (chatColumns.some((column) => column.name === "limited_at")) {
    noteResults("NULL", "SELECT id AS chat_id, strftime('%Y-%m-%dT%H:%M:%fZ', limited_at) AS at FROM chats");
    database.exec("ALTER TABLE chats DROP COLUMN limited_at");
  }
  // limited_at이 생기기 전 버전에서 바로 올라오면 대기 목록만 남아 있다.
  noteResults("NULL", "SELECT w.chat_id, strftime('%Y-%m-%dT%H:%M:%fZ', w.created_at) AS at FROM rate_limit_waits w WHERE NOT EXISTS (SELECT 1 FROM turn_results r WHERE r.chat_id = w.chat_id)");
  if (delegationColumns.some((column) => column.name === "baseline_turn_end")) {
    noteResults("'answer'", "SELECT target_chat_id AS chat_id, strftime('%Y-%m-%dT%H:%M:%fZ', baseline_turn_end) AS at FROM delegations WHERE completed_at IS NULL AND status <> 'failed'");
    database.exec("ALTER TABLE delegations DROP COLUMN baseline_turn_end");
  }
  // 답을 사람이나 부모가 아니라 WAM이 바로 쓰는 위임인지. 뒤에서 도는 명령의 결과까지 기다린다(#359).
  if (!delegationColumns.some((column) => column.name === "automatic")) {
    database.exec("ALTER TABLE delegations ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0");
  }
  if (!(database.prepare("PRAGMA table_info(remote_delegations)").all() as Array<{ name: string }>).some((column) => column.name === "limited_until")) {
    database.exec("ALTER TABLE remote_delegations ADD COLUMN limited_until TEXT");
  }
  // 값이 낀 이유를 화면이 자기 언어로 바꿀 수 있게 틀과 값(JSON)을 함께 둔다(#280).
  for (const table of ["goal_runs", "assignment_runs", "security_scans", "pr_watches", "limit_handovers"]) {
    if (!(database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((column) => column.name === "detail_text")) database.exec(`ALTER TABLE ${table} ADD COLUMN detail_text TEXT`);
  }
  if (!(database.prepare("PRAGMA table_info(orchestration_tasks)").all() as Array<{ name: string }>).some((column) => column.name === "message_text")) database.exec("ALTER TABLE orchestration_tasks ADD COLUMN message_text TEXT");
  if (!(database.prepare("PRAGMA table_info(security_scans)").all() as Array<{ name: string }>).some((column) => column.name === "run_id")) {
    database.exec("ALTER TABLE security_scans ADD COLUMN run_id TEXT NOT NULL DEFAULT ''");
  }
  if (!delegationColumns.some((column) => column.name === "route_json")) {
    database.exec("ALTER TABLE delegations ADD COLUMN route_json TEXT");
  }
  if (!delegationColumns.some((column) => column.name === "history_prompt")) {
    database.exec("ALTER TABLE delegations ADD COLUMN history_prompt TEXT");
  }
  // 실험 런타임은 Claude 캐시 생성·읽기와 합계의 보고/파생 provenance를 과거 원장과 호환되게 확장한다.
  const experimentRunColumns = database.prepare("PRAGMA table_info(experiment_runs)").all() as Array<{ name: string }>;
  if (!experimentRunColumns.some((column) => column.name === "cache_creation_input_tokens")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0");
  }
  if (!experimentRunColumns.some((column) => column.name === "cache_read_input_tokens")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN cache_read_input_tokens INTEGER NOT NULL DEFAULT 0");
  }
  if (!experimentRunColumns.some((column) => column.name === "total_tokens_source")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN total_tokens_source TEXT CHECK(total_tokens_source IN ('reported', 'derived'))");
  }
  if (!experimentRunColumns.some((column) => column.name === "cost_usd")) {
    database.exec("ALTER TABLE experiment_runs ADD COLUMN cost_usd REAL");
  }
  for (const table of ["experiment_nodes", "experiment_judgments"] as const) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "cache_creation_input_tokens")) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.some((column) => column.name === "cache_read_input_tokens")) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN cache_read_input_tokens INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.some((column) => column.name === "total_tokens_source")) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN total_tokens_source TEXT CHECK(total_tokens_source IN ('reported', 'derived'))`);
    }
    if (!columns.some((column) => column.name === "cost_usd")) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN cost_usd REAL`);
    }
  }
  migrateProviderCheckConstraint(database);
  migrateAgentAccounts(database);
  migrateUsageResetSchedules(database);
  migrateClaudeModelLabels(database);
  forgetApprovalAnswers(database);
  database.prepare("DELETE FROM web_sessions WHERE expires_at <= datetime('now')").run();
  deleteExpiredTemporaryUsers(database);
  database.prepare("DELETE FROM one_time_login_codes WHERE created_at <= datetime('now', '-30 days')").run();
  database.prepare("DELETE FROM mfa_login_challenges WHERE expires_at <= datetime('now')").run();
  database.prepare("DELETE FROM mobile_trust_challenges WHERE expires_at <= datetime('now')").run();
  database.prepare("DELETE FROM mobile_trust_login_challenges WHERE expires_at <= datetime('now')").run();
  return database;
}

// 승인 기록에 남아 있던 사용자의 답을 글자 수만 남기고 지운다. 비밀번호를 적은 답도 그대로 들어 있었다.
function forgetApprovalAnswers(database: AppDatabase): void {
  database.prepare(`UPDATE audit_logs SET details = json_set(json_remove(details, '$.answer'), '$.answerLength', length(json_extract(details, '$.answer')))
    WHERE action = 'approval.decide' AND json_valid(details) AND json_type(details, '$.answer') = 'text'`).run();
}

// 예전 표시 형식으로 저장된 Claude 모델 이름("Opus 5 5")을 새 형식("Opus 5.5")으로 한 번 정규화한다(#202).
// 사용량 분석이 모델 이름으로 묶으므로 그대로 두면 같은 모델이 두 줄로 갈라진다. 정규화 뒤에는 GLOB에 걸리지 않아 다시 돌지 않는다.
function migrateClaudeModelLabels(database: AppDatabase): void {
  for (const table of ["token_usage_events", "chats"] as const) {
    const rows = database.prepare(`SELECT DISTINCT model FROM ${table} WHERE provider = 'claude' AND model GLOB '* [0-9]* [0-9]*'`).all() as Array<{ model: string }>;
    const update = database.prepare(`UPDATE ${table} SET model = ? WHERE provider = 'claude' AND model = ?`);
    for (const { model } of rows) {
      const next = normalizeClaudeModelLabel(model);
      if (next !== model) update.run(next, model);
    }
  }
}

// Phase 8.1의 초기 table은 preview screenshot 한 종류만 허용했다. SQLite CHECK는 ALTER할 수 없어
// 기존 artifact를 그대로 복사하면서 visual diff 종류를 추가한다.
function migrateWorkbenchArtifactKinds(database: AppDatabase): void {
  const row = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_workbench_artifacts'").get() as { sql: string } | undefined;
  if (!row?.sql || row.sql.includes("'visual_diff'")) return;
  database.pragma("foreign_keys = OFF");
  database.pragma("legacy_alter_table = ON");
  try {
    database.transaction(() => {
      database.exec("ALTER TABLE task_workbench_artifacts RENAME TO task_workbench_artifacts_legacy");
      database.exec(`CREATE TABLE task_workbench_artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('preview_screenshot', 'visual_diff')),
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      database.exec(`INSERT INTO task_workbench_artifacts(id, task_id, kind, path, sha256, size_bytes, metadata_json, created_by, created_at)
        SELECT id, task_id, kind, path, sha256, size_bytes, metadata_json, created_by, created_at FROM task_workbench_artifacts_legacy`);
      database.exec("DROP TABLE task_workbench_artifacts_legacy");
      database.exec("CREATE INDEX IF NOT EXISTS idx_task_workbench_artifacts_task ON task_workbench_artifacts(task_id, created_at DESC)");
    })();
  } finally {
    database.pragma("legacy_alter_table = OFF");
    database.pragma("foreign_keys = ON");
  }
}

// 초기 알림 예약은 공급자 하나 또는 공급자+창만 키로 사용했다. 계정마다 사용량 창이 독립적이므로
// 기본 계정에 기존 행을 귀속시키면서 provider+account_id+window_id 키로 한 번만 재구성한다.
function migrateUsageResetSchedules(database: AppDatabase): void {
  const columns = database.prepare("PRAGMA table_info(usage_reset_schedules)").all() as Array<{ name: string; pk: number }>;
  const primaryKey = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
  if (primaryKey.join(",") === "provider,account_id,window_id") return;
  const hasAccountId = columns.some((column) => column.name === "account_id");
  database.transaction(() => {
    database.exec("ALTER TABLE usage_reset_schedules RENAME TO usage_reset_schedules_legacy");
    database.exec(`
      CREATE TABLE usage_reset_schedules (
        provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude', 'grok', 'antigravity')),
        account_id INTEGER NOT NULL REFERENCES agent_accounts(id) ON DELETE CASCADE,
        window_id TEXT NOT NULL,
        scheduled_reset_at TEXT NOT NULL,
        used_percent REAL,
        notified_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(provider, account_id, window_id)
      )
    `);
    database.exec(hasAccountId ? `
      INSERT INTO usage_reset_schedules(provider, account_id, window_id, scheduled_reset_at, used_percent, notified_at, updated_at)
      SELECT provider, account_id, window_id, scheduled_reset_at, used_percent, notified_at, updated_at
      FROM usage_reset_schedules_legacy
      WHERE EXISTS (SELECT 1 FROM agent_accounts a WHERE a.id = usage_reset_schedules_legacy.account_id)
    ` : `
      INSERT INTO usage_reset_schedules(provider, account_id, window_id, scheduled_reset_at, used_percent, notified_at, updated_at)
      SELECT l.provider, a.id, l.window_id, l.scheduled_reset_at, l.used_percent, l.notified_at, l.updated_at
      FROM usage_reset_schedules_legacy l
      JOIN agent_accounts a ON a.provider = l.provider AND a.is_default = 1
    `);
    database.exec("DROP TABLE usage_reset_schedules_legacy");
  })();
}

// 공급자 CHECK 제약에 나중에 추가된 공급자(grok·antigravity)를 반영한다. SQLite는 제약만 바꾸는 ALTER를
// 지원하지 않아 테이블을 통째로 다시 만들어야 하는데, 스키마 상수를 그대로 쓰면 그동안 ADD COLUMN으로 늘어난
// 컬럼이 빠진다 — 그래서 현재 DB에 실제로 저장된 CREATE 문을 읽어 제약 문구만 치환한다.
// 공급자를 추가할 때 대상 테이블을 빠뜨리면 그 테이블에 새 공급자 행을 넣는 순간 CHECK 오류가 나므로(#195),
// 고정 목록 대신 옛 공급자 목록 제약을 가진 테이블을 전부 찾는다.
const PROVIDER_CHECK_LIST = "IN ('codex', 'claude', 'grok', 'antigravity')";
const LEGACY_PROVIDER_CHECK_PATTERN = /IN \('codex', 'claude'(?:, 'grok')?\)/g;

function migrateProviderCheckConstraint(database: AppDatabase): void {
  const tableSql = (table: string): string | null => {
    const row = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string | null } | undefined;
    return row?.sql ?? null;
  };
  const candidates = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%''codex'', ''claude''%'").all() as Array<{ name: string }>;
  const pending = candidates.map((row) => row.name).filter((table) => {
    const sql = tableSql(table);
    return !!sql && new RegExp(LEGACY_PROVIDER_CHECK_PATTERN.source).test(sql);
  });
  if (!pending.length) return;
  // 재생성 중에는 외래키를 꺼야 한다. chats를 ON DELETE CASCADE로 참조하는 테이블이 여럿이라, 켜둔 채
  // DROP TABLE을 하면 승인·토큰 사용량 등 연결된 행이 통째로 지워진다.
  database.pragma("foreign_keys = OFF");
  // RENAME이 다른 테이블의 외래키 참조까지 임시 이름으로 고쳐 쓰지 않게 예전 동작으로 되돌린다.
  database.pragma("legacy_alter_table = ON");
  try {
    database.transaction(() => {
      for (const table of pending) {
        const sql = tableSql(table);
        if (!sql) continue;
        const indexes = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table) as Array<{ sql: string }>;
        // DROP TABLE은 그 테이블의 트리거도 지운다(예: credential_vault_mcp_bindings의 고아 자격 정리 트리거).
        const triggers = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL").all(table) as Array<{ sql: string }>;
        const temporary = `${table}_provider_check_migration`;
        database.exec(sql
          .replace(/CREATE TABLE\s+"?[A-Za-z_][A-Za-z0-9_]*"?/, `CREATE TABLE ${temporary}`)
          .replace(LEGACY_PROVIDER_CHECK_PATTERN, PROVIDER_CHECK_LIST));
        // 원본 CREATE 문을 그대로 쓴 덕분에 컬럼 순서가 같아 위치 기반 복사가 안전하다.
        database.exec(`INSERT INTO ${temporary} SELECT * FROM ${table}`);
        database.exec(`DROP TABLE ${table}`);
        database.exec(`ALTER TABLE ${temporary} RENAME TO ${table}`);
        // DROP TABLE에서 같이 사라진 인덱스를 원래 정의 그대로 되살린다.
        for (const index of indexes) database.exec(index.sql);
        for (const trigger of triggers) database.exec(trigger.sql);
      }
    })();
    const violations = database.pragma("foreign_key_check") as unknown[];
    if (violations.length) throw new Error(`공급자 제약 마이그레이션 후 외래키 위반이 ${violations.length}건 발견되었습니다.`);
  } finally {
    database.pragma("legacy_alter_table = OFF");
    database.pragma("foreign_keys = ON");
  }
}

// 공급자 이름은 화면에서 따로 보이므로 기본 계정 이름에는 넣지 않는다(#134).
const DEFAULT_ACCOUNT_LABEL = "기본";

// 공급자별 기본 계정을 보장하고, 계정 개념 도입 이전에 만들어진 채팅·사용량 행을 그 기본 계정에 귀속시킨다.
// 기본 계정은 config_dir가 NULL이라 환경변수를 주입하지 않으므로, 기존 ~/.claude·~/.codex·~/.grok·~/.gemini 인증이 그대로 쓰인다.
function migrateAgentAccounts(database: AppDatabase): void {
  // 예전 기본 이름은 공급자 이름과 겹쳐 보여 "기본"으로 줄인다. 사용자가 직접 바꾼 이름은 건드리지 않는다(#134).
  const oldDefaultLabels = { codex: "기본 Codex 계정", claude: "기본 Claude 계정", grok: "기본 Grok 계정", antigravity: "기본 Antigravity 계정" } as const;
  for (const provider of PROVIDER_IDS) {
    database.prepare(`
      INSERT INTO agent_accounts(provider, label, slug, config_dir, is_default)
      SELECT ?, ?, 'default', NULL, 1
      WHERE NOT EXISTS (SELECT 1 FROM agent_accounts WHERE provider = ? AND is_default = 1)
    `).run(provider, DEFAULT_ACCOUNT_LABEL, provider);
    const renamed = database.prepare("UPDATE agent_accounts SET label = ?, updated_at = CURRENT_TIMESTAMP WHERE provider = ? AND is_default = 1 AND label = ?")
      .run(DEFAULT_ACCOUNT_LABEL, provider, oldDefaultLabels[provider]);
    // 토큰 통계는 기록할 때의 이름을 갖고 있어, 이름을 바꾼 그때 한 번만 함께 맞춘다.
    if (renamed.changes) {
      database.prepare("UPDATE token_usage_events SET account_label = ? WHERE provider = ? AND account_label = ?")
        .run(DEFAULT_ACCOUNT_LABEL, provider, oldDefaultLabels[provider]);
    }
  }
  // 예전에는 Claude 응답 하나를 블록마다 여러 줄로 저장했다(#134). 원본이 지워져 다시 읽지 못한 기록에 남은 중복을 한 번만 표시한다(#236).
  // 같은 세션에서 입력과 캐시 양이 바로 다음 줄과 모두 같으면 한 응답이며, 출력이 다 채워진 마지막 줄만 센다.
  const tokenColumns = database.prepare("PRAGMA table_info(token_usage_events)").all() as Array<{ name: string }>;
  if (!tokenColumns.some((column) => column.name === "cache_creation_5m_tokens")) {
    database.exec("ALTER TABLE token_usage_events ADD COLUMN cache_creation_5m_tokens INTEGER NOT NULL DEFAULT 0");
  }
  if (!tokenColumns.some((column) => column.name === "duplicate")) {
    database.transaction(() => {
      database.exec("ALTER TABLE token_usage_events ADD COLUMN duplicate INTEGER NOT NULL DEFAULT 0");
      database.exec(`
        UPDATE token_usage_events SET duplicate = 1 WHERE rowid IN (
          SELECT id FROM (
            SELECT rowid AS id, input_tokens, cache_creation_input_tokens AS created, cache_read_input_tokens AS reused,
              LEAD(input_tokens) OVER same_session AS next_input, LEAD(cache_creation_input_tokens) OVER same_session AS next_created,
              LEAD(cache_read_input_tokens) OVER same_session AS next_reused
            FROM token_usage_events WHERE provider = 'claude' AND substr(message_id, 1, 7) <> 'claude:'
            WINDOW same_session AS (PARTITION BY session_id ORDER BY occurred_at, rowid)
          ) WHERE created + reused > 0 AND input_tokens = next_input AND created = next_created AND reused = next_reused
        )
      `);
    })();
  }
  const chatColumns = database.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>;
  if (!chatColumns.some((column) => column.name === "account_id")) {
    database.exec("ALTER TABLE chats ADD COLUMN account_id INTEGER REFERENCES agent_accounts(id) ON DELETE SET NULL");
  }
  // account_id가 비어 있는 채팅(기존 행 전부)은 자기 공급자의 기본 계정에서 만들어진 것이다.
  database.exec(`
    UPDATE chats SET account_id = (SELECT id FROM agent_accounts a WHERE a.provider = chats.provider AND a.is_default = 1)
    WHERE account_id IS NULL
  `);
  // 사용량은 공급자당 한 행이었지만 계정마다 한도가 따로라 (provider, account_id) 복합 키로 재구성한다.
  const usageColumns = database.prepare("PRAGMA table_info(usage_status)").all() as Array<{ name: string; pk: number }>;
  if (!usageColumns.some((column) => column.name === "account_id")) {
    database.transaction(() => {
      database.exec("ALTER TABLE usage_status RENAME TO usage_status_legacy");
      database.exec(`
        CREATE TABLE usage_status (
          provider TEXT NOT NULL,
          account_id INTEGER NOT NULL,
          monitor_status TEXT NOT NULL DEFAULT 'starting',
          data_status TEXT NOT NULL DEFAULT 'unavailable',
          error_code TEXT,
          summary TEXT,
          used_percent REAL,
          remaining_percent REAL,
          reset_at TEXT,
          details_json TEXT,
          last_checked_at TEXT,
          last_success_at TEXT,
          PRIMARY KEY(provider, account_id)
        )
      `);
      database.exec(`
        INSERT INTO usage_status(provider, account_id, monitor_status, data_status, error_code, summary,
          used_percent, remaining_percent, reset_at, details_json, last_checked_at, last_success_at)
        SELECT l.provider, (SELECT id FROM agent_accounts a WHERE a.provider = l.provider AND a.is_default = 1),
          l.monitor_status, l.data_status, l.error_code, l.summary,
          l.used_percent, l.remaining_percent, l.reset_at, l.details_json, l.last_checked_at, l.last_success_at
        FROM usage_status_legacy l
        WHERE EXISTS (SELECT 1 FROM agent_accounts a WHERE a.provider = l.provider AND a.is_default = 1)
      `);
      database.exec("DROP TABLE usage_status_legacy");
    })();
  }
  // 여러 컴퓨터의 사용량이 같은 계정인지 비교할 해시(#121).
  if (!usageColumns.some((column) => column.name === "account_key")) database.exec("ALTER TABLE usage_status ADD COLUMN account_key TEXT");
  database.prepare("INSERT OR IGNORE INTO usage_monitor_settings(id, scope) VALUES (1, 'default')").run();
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_prompt_queue (
      id TEXT PRIMARY KEY,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'sending', 'sent', 'cancelled', 'failed')),
      error TEXT,
      idempotency_key TEXT,
      request_fingerprint TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_chat_prompt_queue_chat ON chat_prompt_queue(chat_id, status, created_at);
  `);
  // 데스크톱 앱의 프로젝트 없는 대화를 모으는 프로젝트를 표시한다(#104).
  const projectColumns = database.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!projectColumns.some((column) => column.name === "projectless")) {
    database.exec("ALTER TABLE projects ADD COLUMN projectless INTEGER NOT NULL DEFAULT 0");
  }
  // 토론 1단계로 이미 만들어진 DB에 멈춤 상태를 추가한다(#99).
  const discussionColumns = database.prepare("PRAGMA table_info(discussions)").all() as Array<{ name: string }>;
  if (!discussionColumns.some((column) => column.name === "paused")) {
    database.exec("ALTER TABLE discussions ADD COLUMN paused INTEGER NOT NULL DEFAULT 0");
  }
  // 쟁점이 없을 때까지 이어가는 옵션과 의견을 보낸 주체를 추가한다(#99).
  if (!discussionColumns.some((column) => column.name === "until_resolved")) {
    database.exec("ALTER TABLE discussions ADD COLUMN until_resolved INTEGER NOT NULL DEFAULT 0");
  }
  const discussionMessageColumns = database.prepare("PRAGMA table_info(discussion_messages)").all() as Array<{ name: string }>;
  if (!discussionMessageColumns.some((column) => column.name === "author")) {
    database.exec("ALTER TABLE discussion_messages ADD COLUMN author TEXT NOT NULL DEFAULT 'user' CHECK(author IN ('user', 'agent'))");
  }
  const promptQueueColumns = database.prepare("PRAGMA table_info(chat_prompt_queue)").all() as Array<{ name: string }>;
  if (!promptQueueColumns.some((column) => column.name === "idempotency_key")) {
    database.exec("ALTER TABLE chat_prompt_queue ADD COLUMN idempotency_key TEXT");
  }
  if (!promptQueueColumns.some((column) => column.name === "request_fingerprint")) {
    database.exec("ALTER TABLE chat_prompt_queue ADD COLUMN request_fingerprint TEXT");
  }
  // 사용자가 직접 쓴 글이면 쓴 때(밀리초). PR 의견처럼 WAM이 대신 넣은 글은 0이다(#372).
  if (!promptQueueColumns.some((column) => column.name === "written_at")) {
    database.exec("ALTER TABLE chat_prompt_queue ADD COLUMN written_at INTEGER NOT NULL DEFAULT 0");
  }
  database.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_prompt_queue_idempotency ON chat_prompt_queue(idempotency_key) WHERE idempotency_key IS NOT NULL");
  // 수동 중단(interrupt)으로 자동 배출이 일시 정지된 채팅은 서버 재시작 뒤에도 보류 상태를 유지한다.
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_prompt_queue_pauses (
      chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      paused_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // 채팅의 계정을 바꾸기 전에 쓰던 대화. 그 계정으로 되돌리면 이어 간다(#435). 한 계정에서 여러 대화를 했을 수 있어 대화마다 한 줄이다.
  const savedColumns = (database.prepare("PRAGMA table_info(chat_account_sessions)").all() as Array<{ name: string }>).map((column) => column.name);
  // 미리보기 버전은 채팅과 계정마다 한 줄만 적었다. 같은 대화가 두 번 적혀 있으면 나중 것을 남긴다.
  const savedBefore = savedColumns.length > 0 && !savedColumns.includes("saved_at");
  database.transaction(() => {
    if (savedBefore) database.exec(`DROP VIEW IF EXISTS chat_conversations; DROP TRIGGER IF EXISTS claim_new_conversation; DROP TRIGGER IF EXISTS claim_changed_conversation;
      DROP INDEX IF EXISTS idx_saved_session_owner; ALTER TABLE chat_account_sessions RENAME TO chat_account_sessions_before;`);
    database.exec(`
      CREATE TABLE IF NOT EXISTS chat_account_sessions (
        chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        account_id INTEGER NOT NULL REFERENCES agent_accounts(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        history_file TEXT NOT NULL,
        orchestration_notified_at TEXT,
        saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY (provider, provider_session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_saved_session_chat ON chat_account_sessions(chat_id);
    `);
    if (savedBefore) database.exec(`INSERT OR REPLACE INTO chat_account_sessions(chat_id, account_id, provider, provider_session_id, history_file, orchestration_notified_at)
      SELECT chat_id, account_id, provider, provider_session_id, history_file, ${savedColumns.includes("orchestration_notified_at") ? "orchestration_notified_at" : "NULL"} FROM chat_account_sessions_before ORDER BY rowid;
      DROP TABLE chat_account_sessions_before;`);
  })();
  // 예전 복원으로 중복된 연결은 현재 채팅을 우선한다. 현재 대화가 되면 이전 연결도 같은 문장에서 끊는다.
  database.exec(`
    DELETE FROM chat_account_sessions AS s WHERE EXISTS (
      SELECT 1 FROM chats c WHERE c.provider = s.provider AND c.provider_session_id = s.provider_session_id
    );
    CREATE TRIGGER IF NOT EXISTS claim_new_conversation AFTER INSERT ON chats WHEN NEW.provider_session_id IS NOT NULL
    BEGIN
      DELETE FROM chat_account_sessions WHERE provider = NEW.provider AND provider_session_id = NEW.provider_session_id;
    END;
    -- CLI에서 /clear나 /resume으로 대화가 바뀌면, 오케스트레이션 안내를 들었는지도 그 대화의 것으로 바꾼다. 번호를 처음 알게 된 것은 같은 대화다.
    CREATE TRIGGER IF NOT EXISTS claim_changed_conversation AFTER UPDATE OF provider_session_id ON chats
    WHEN OLD.provider_session_id IS NOT NEW.provider_session_id
    BEGIN
      UPDATE chats SET orchestration_notified_at = (
        SELECT orchestration_notified_at FROM chat_account_sessions WHERE provider = NEW.provider AND provider_session_id = NEW.provider_session_id
      ) WHERE id = NEW.id AND OLD.provider_session_id IS NOT NULL;
      DELETE FROM chat_account_sessions WHERE provider = NEW.provider AND provider_session_id = NEW.provider_session_id;
    END;
    CREATE VIEW IF NOT EXISTS chat_conversations AS
      SELECT id AS chat_id, provider, provider_session_id,
        COALESCE(account_id, (SELECT id FROM agent_accounts a WHERE a.provider = chats.provider AND a.is_default = 1)) AS account_id,
        history_file, orchestration_notified_at, 1 AS active, NULL AS saved_at FROM chats
      UNION ALL
      SELECT chat_id, provider, provider_session_id, account_id, history_file, orchestration_notified_at, 0, saved_at FROM chat_account_sessions s
      WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.provider = s.provider AND c.provider_session_id = s.provider_session_id);
  `);
  // 삭제된 Codex 원본 채팅이 살아있는 분기(history_base)의 기반 롤아웃으로 남아 있어야 할 때,
  // history-sync가 해당 세션을 다시 목록에 부활시키지 않도록 기록한다.
  database.exec(`
    CREATE TABLE IF NOT EXISTS retained_deleted_sessions (
      provider TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      history_file TEXT NOT NULL,
      deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (provider, provider_session_id)
    );
  `);
  // 훅으로 온 권한 요청의 답을 기다리는 시간(#432). 기본값은 shared/approval-wait.ts와 같다.
  if (!database.prepare("SELECT 1 FROM pragma_table_info('cli_prompt_automation_settings') WHERE name = 'approval_wait_minutes'").get()) {
    database.exec("ALTER TABLE cli_prompt_automation_settings ADD COLUMN approval_wait_minutes INTEGER NOT NULL DEFAULT 60");
  }
  // AI가 돌아간 뒤에도 답을 기다리는 브라우저·휴대폰·명령·터미널의 승인 요청(#449). 서버를 다시 켜면 이것을 보고 채팅이 다시 묻게 한다. 무엇을 물었는지는 적지 않는다.
  database.exec(`
    CREATE TABLE IF NOT EXISTS tool_requests (
      id TEXT PRIMARY KEY,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      tool TEXT NOT NULL,
      asked_at INTEGER NOT NULL,
      waited_at INTEGER NOT NULL
    );
  `);
}
