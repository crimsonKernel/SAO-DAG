import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Store } from '../lib/store.mjs';

const versionTwoSchema = [
  'CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, graph TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL) STRICT',
  'CREATE TABLE presets (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT',
  'CREATE TABLE templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, graph TEXT NOT NULL, presets TEXT NOT NULL, created_at TEXT NOT NULL) STRICT',
  'CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, conversations TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT',
  'CREATE TABLE runs (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, graph TEXT NOT NULL, presets TEXT NOT NULL, submitted_inputs TEXT NOT NULL, inputs TEXT NOT NULL, workspace_id TEXT REFERENCES workspaces(id), output TEXT, error TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT) STRICT',
  'CREATE INDEX runs_recent ON runs(created_at DESC)',
  'CREATE INDEX runs_queue ON runs(status, created_at)',
  'CREATE TABLE steps (run_id TEXT NOT NULL REFERENCES runs(id), node_id TEXT NOT NULL, status TEXT NOT NULL, output TEXT, error TEXT, started_at TEXT, finished_at TEXT, PRIMARY KEY(run_id,node_id)) STRICT',
  'CREATE TABLE execution_events (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, provider TEXT NOT NULL, event TEXT NOT NULL, created_at TEXT NOT NULL) STRICT',
  'CREATE INDEX execution_events_workspace ON execution_events(workspace_id,id)',
].join(';');

test('SQLite v2 upgrades existing workspaces, run attribution, review tracking, Codex sources, and run events to schema v8', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-migrate-v2-'));
  const database = join(dir, 'sao.sqlite');
  try {
    const db = new DatabaseSync(database);
    db.exec(`${versionTwoSchema}; PRAGMA user_version=2; INSERT INTO workspaces(id,name,conversations,created_at,updated_at) VALUES('workspace-1','Existing','{}','created','updated');`);
    db.close();
    const store = new Store(dir);
    try {
      assert.equal(store.get('PRAGMA user_version').user_version, 8);
      assert.equal(store.getWorkspace('workspace-1').name, 'Existing');
      assert.equal(store.getWorkspace('workspace-1').projectRootId, null);
      assert.equal(store.setProjectRoot('workspace-1', 'repo').projectRootId, 'repo');
    } finally { store.close(); }
  } finally { rmSync(dir, {recursive:true,force:true}); }
});
