CREATE TABLE authority_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          history_generation INTEGER NOT NULL CHECK (history_generation >= 1),
          created_at TEXT NOT NULL
        ) STRICT;
CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          provider TEXT NOT NULL CHECK (provider IN ('openai')),
          history_generation INTEGER NOT NULL,
          last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_event_sequence >= 0),
          connection_epoch INTEGER NOT NULL DEFAULT 0 CHECK (connection_epoch >= 0),
          owner TEXT NOT NULL DEFAULT 'none',
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        , android_device_id TEXT) STRICT;
CREATE TABLE command_receipts (
          command_id TEXT PRIMARY KEY,
          history_generation INTEGER NOT NULL,
          session_id TEXT,
          protocol_version INTEGER NOT NULL,
          command_type TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          envelope_json TEXT CHECK (envelope_json IS NULL OR json_valid(envelope_json)),
          state TEXT NOT NULL CHECK (state IN ('succeeded', 'failed', 'indeterminate')),
          outcome_json TEXT NOT NULL CHECK (json_valid(outcome_json)),
          received_at TEXT NOT NULL,
          completed_at TEXT NOT NULL,
          content_erased_at TEXT
        ) STRICT;
CREATE TABLE session_events (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          event_id TEXT NOT NULL UNIQUE,
          history_generation INTEGER NOT NULL,
          protocol_version INTEGER NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          event_class TEXT NOT NULL CHECK (event_class IN ('control', 'timeline')),
          event_type TEXT NOT NULL,
          command_id TEXT,
          envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (session_id, sequence)
        ) STRICT, WITHOUT ROWID;
CREATE TABLE client_cursors (
          client_id TEXT NOT NULL,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          through_sequence INTEGER NOT NULL CHECK (through_sequence >= 0),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (client_id, session_id)
        ) STRICT, WITHOUT ROWID;
CREATE TABLE deletion_tombstones (
          tombstone_id TEXT PRIMARY KEY,
          scope TEXT NOT NULL CHECK (scope IN ('session', 'all')),
          target_session_id TEXT,
          history_generation INTEGER NOT NULL,
          deleted_through_sequence INTEGER,
          command_id TEXT NOT NULL,
          deleted_at TEXT NOT NULL,
          CHECK (
            (scope = 'session' AND target_session_id IS NOT NULL AND deleted_through_sequence IS NOT NULL)
            OR (scope = 'all' AND target_session_id IS NULL AND deleted_through_sequence IS NULL)
          )
        ) STRICT;
CREATE INDEX session_events_type ON session_events(session_id, event_type, sequence);
CREATE INDEX session_events_task_projection
          ON session_events(session_id, event_type, json_extract(envelope_json, '$.taskId'), sequence);
CREATE INDEX command_receipts_session ON command_receipts(session_id);
CREATE TABLE operator_actions (
          command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('abort','permission_once','permission_reject','question_reply')),
          request_id TEXT,
          answers_json TEXT,
          state TEXT NOT NULL CHECK (state IN ('pending','dispatching','completed','indeterminate','failed')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        ) STRICT;
CREATE INDEX operator_actions_task ON operator_actions(session_id, task_id, state);
CREATE TABLE delegations (
          delegation_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          command_id TEXT NOT NULL REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          provider_session_id TEXT NOT NULL,
          provider_call_id TEXT NOT NULL,
          callback_state TEXT NOT NULL CHECK (callback_state IN ('waiting_terminal','eligible','sending','sent','indeterminate')),
          terminal_event_sequence INTEGER,
          callback_output_json TEXT CHECK (callback_output_json IS NULL OR json_valid(callback_output_json)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (session_id, task_id),
          UNIQUE (session_id, provider_session_id, provider_call_id)
        ) STRICT;
CREATE INDEX delegations_task ON delegations(session_id, task_id);
CREATE TABLE delegation_steers (
          steer_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          delegation_id TEXT NOT NULL REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          provider_session_id TEXT NOT NULL,
          provider_call_id TEXT NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          instruction TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending','dispatching','completed','indeterminate','failed')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT, after_hidden_question INTEGER NOT NULL DEFAULT 0 CHECK (after_hidden_question IN (0,1)),
          UNIQUE (session_id, provider_session_id, provider_call_id)
        ) STRICT;
CREATE INDEX delegation_steers_task
          ON delegation_steers(session_id, delegation_id, task_id, state);
CREATE TABLE voice_settings_defaults (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          schema_version INTEGER NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
          updated_at TEXT NOT NULL
        ) STRICT;
CREATE TABLE voice_session_settings (
          session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
          schema_version INTEGER NOT NULL,
          desired_revision INTEGER NOT NULL CHECK (desired_revision >= 1),
          applied_revision INTEGER NOT NULL CHECK (applied_revision >= 1),
          apply_state TEXT NOT NULL CHECK (apply_state IN ('applied','pending','failed')),
          desired_json TEXT NOT NULL CHECK (json_valid(desired_json)),
          applied_json TEXT NOT NULL CHECK (json_valid(applied_json)),
          error_code TEXT,
          error_message TEXT,
          error_retryable INTEGER CHECK (error_retryable IS NULL OR error_retryable IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
CREATE TABLE context_snapshots (
          snapshot_id TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL,
          voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          captured_through_sequence INTEGER NOT NULL CHECK (captured_through_sequence >= 0),
          snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
          created_at TEXT NOT NULL,
          UNIQUE (voice_session_id, thread_generation, context_epoch, snapshot_id)
        ) STRICT;
CREATE INDEX context_snapshots_session_epoch
          ON context_snapshots (voice_session_id, context_epoch, captured_through_sequence);
CREATE TABLE voice_projection_tasks (
          delegation_id TEXT PRIMARY KEY REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          policy_version INTEGER NOT NULL CHECK (policy_version = 1),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          terminal_source_sequence INTEGER,
          admitted_progress INTEGER NOT NULL DEFAULT 0 CHECK (admitted_progress >= 0),
          coalesced_progress INTEGER NOT NULL DEFAULT 0 CHECK (coalesced_progress >= 0),
          admitted_waiting INTEGER NOT NULL DEFAULT 0 CHECK (admitted_waiting >= 0),
          coalesced_waiting INTEGER NOT NULL DEFAULT 0 CHECK (coalesced_waiting >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (session_id, task_id)
        ) STRICT;
CREATE TABLE voice_projection_updates (
          delegation_id TEXT NOT NULL REFERENCES voice_projection_tasks(delegation_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          policy_version INTEGER NOT NULL CHECK (policy_version = 1),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          source_sequence INTEGER NOT NULL CHECK (source_sequence > 0),
          kind TEXT NOT NULL CHECK (kind IN (
            'accepted','progress','waiting_for_question','completed','failed','cancelled'
          )),
          terminal INTEGER NOT NULL CHECK (terminal IN (0, 1)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (delegation_id, source_sequence),
          FOREIGN KEY (session_id, source_sequence)
            REFERENCES session_events(session_id, sequence) ON DELETE CASCADE,
          CHECK (
            (terminal = 1 AND kind IN ('completed','failed','cancelled')) OR
            (terminal = 0 AND kind IN ('accepted','progress','waiting_for_question'))
          )
        ) STRICT;
CREATE UNIQUE INDEX voice_projection_one_accepted
          ON voice_projection_updates (delegation_id) WHERE kind = 'accepted';
CREATE UNIQUE INDEX voice_projection_one_waiting
          ON voice_projection_updates (delegation_id) WHERE kind = 'waiting_for_question';
CREATE UNIQUE INDEX voice_projection_one_terminal
          ON voice_projection_updates (delegation_id) WHERE terminal = 1;
CREATE INDEX voice_projection_updates_order
          ON voice_projection_updates (delegation_id, source_sequence);
CREATE TABLE coordinator_worker_tasks (
          worker_task_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          delegation_id TEXT NOT NULL REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          coordinator_opencode_session_id TEXT NOT NULL,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          worker_principal_id TEXT NOT NULL,
          capability_verifier TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active','completed')),
          highest_report_sequence INTEGER NOT NULL DEFAULT 0
            CHECK (highest_report_sequence >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          CHECK (
            (state = 'active' AND completed_at IS NULL)
            OR (state = 'completed' AND completed_at IS NOT NULL)
          ),
          UNIQUE (session_id, worker_task_id)
        ) STRICT;
CREATE INDEX coordinator_worker_tasks_parent
          ON coordinator_worker_tasks(session_id, delegation_id, task_id, state);
CREATE TABLE coordinator_worker_reports (
          report_id TEXT PRIMARY KEY,
          worker_task_id TEXT NOT NULL
            REFERENCES coordinator_worker_tasks(worker_task_id) ON DELETE CASCADE,
          policy_version INTEGER NOT NULL CHECK (policy_version > 0),
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          kind TEXT NOT NULL
            CHECK (kind IN ('status','completed','blocked','decision_needed')),
          summary TEXT NOT NULL,
          provenance_json TEXT NOT NULL CHECK (json_valid(provenance_json)),
          metrics_json TEXT NOT NULL CHECK (json_valid(metrics_json)),
          delivery_state TEXT NOT NULL CHECK (delivery_state IN ('pending','consumed')),
          accepted_at TEXT NOT NULL,
          consumed_at TEXT,
          CHECK (
            (delivery_state = 'pending' AND consumed_at IS NULL)
            OR (delivery_state = 'consumed' AND consumed_at IS NOT NULL)
          ),
          UNIQUE (worker_task_id, sequence)
        ) STRICT;
CREATE INDEX coordinator_worker_reports_delivery
          ON coordinator_worker_reports(worker_task_id, delivery_state, sequence);
CREATE TABLE late_outcome_candidates (
          candidate_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          delegation_id TEXT NOT NULL REFERENCES delegations(delegation_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          terminal_event_sequence INTEGER NOT NULL CHECK (terminal_event_sequence > 0),
          origin_event_sequence INTEGER,
          policy_version INTEGER NOT NULL CHECK (policy_version > 0),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          outcome_kind TEXT NOT NULL CHECK (outcome_kind IN ('compile','search','research')),
          terminal_kind TEXT NOT NULL
            CHECK (terminal_kind IN ('TaskCompleted','TaskFailed','TaskCancelled')),
          information TEXT NOT NULL,
          information_utf8_bytes INTEGER NOT NULL
            CHECK (
              information_utf8_bytes > 0
              AND information_utf8_bytes <= 2048
            ),
          state TEXT NOT NULL CHECK (state IN ('hidden','presented','explicitly_retrieved')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          claimed_at TEXT,
          CHECK (
            (state = 'hidden' AND claimed_at IS NULL)
            OR (state IN ('presented','explicitly_retrieved') AND claimed_at IS NOT NULL)
          ),
          UNIQUE (session_id, delegation_id, task_id, terminal_event_sequence)
        ) STRICT;
CREATE INDEX late_outcome_candidates_context
          ON late_outcome_candidates(session_id, context_epoch, state, terminal_event_sequence);
CREATE TABLE late_outcome_decision_counts (
          reason TEXT PRIMARY KEY CHECK (reason IN (
            'eligible','explicitly_retrieved','already_presented','context_epoch_mismatch',
            'session_mismatch','unlinked','relevance_not_direct'
          )),
          decision_count INTEGER NOT NULL CHECK (decision_count >= 0)
        ) STRICT;
CREATE TABLE deletion_previews (
          token_hash TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('session','all')),
          target_session_id TEXT,
          session_generations_json TEXT NOT NULL CHECK (json_valid(session_generations_json)),
          target_fingerprint TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at TEXT,
          created_at TEXT NOT NULL,
          CHECK (
            (scope = 'session' AND target_session_id IS NOT NULL)
            OR (scope = 'all' AND target_session_id IS NULL)
          )
        ) STRICT;
CREATE TABLE deletion_operations (
          deletion_operation_id TEXT PRIMARY KEY,
          command_id TEXT NOT NULL UNIQUE,
          request_hash TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          anchor_session_id TEXT NOT NULL,
          provider TEXT NOT NULL CHECK (provider IN ('openai')),
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          event_id TEXT NOT NULL,
          command_created_at TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('session','all')),
          global_scope INTEGER NOT NULL DEFAULT 0 CHECK (global_scope IN (0,1)),
          target_session_id TEXT,
          state TEXT NOT NULL
            CHECK (state IN ('pending','failed','indeterminate','backend-verified','finalized')),
          session_count INTEGER NOT NULL CHECK (session_count > 0),
          target_count INTEGER NOT NULL CHECK (target_count >= 0),
          verified_count INTEGER NOT NULL DEFAULT 0 CHECK (verified_count >= 0),
          failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
          indeterminate_count INTEGER NOT NULL DEFAULT 0 CHECK (indeterminate_count >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finalized_at TEXT,
          CHECK (
            (scope = 'session' AND target_session_id IS NOT NULL)
            OR (scope = 'all' AND target_session_id IS NULL)
          ),
          CHECK (
            (state = 'finalized' AND finalized_at IS NOT NULL)
            OR (state <> 'finalized' AND finalized_at IS NULL)
          ),
          CHECK (verified_count + failed_count + indeterminate_count <= target_count)
        ) STRICT;
CREATE TABLE deletion_operation_sessions (
          deletion_operation_id TEXT NOT NULL
            REFERENCES deletion_operations(deletion_operation_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          history_generation INTEGER NOT NULL CHECK (history_generation > 0),
          deleted_through_sequence INTEGER NOT NULL CHECK (deleted_through_sequence >= 0),
          PRIMARY KEY (deletion_operation_id, session_id)
        ) STRICT, WITHOUT ROWID;
CREATE INDEX deletion_operation_sessions_frozen
          ON deletion_operation_sessions(session_id, deletion_operation_id);
CREATE TABLE deletion_operation_targets (
          deletion_operation_id TEXT NOT NULL
            REFERENCES deletion_operations(deletion_operation_id) ON DELETE CASCADE,
          voice_session_id TEXT NOT NULL,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          opencode_session_id TEXT NOT NULL,
          directory TEXT NOT NULL,
          agent TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          variant TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active','superseded')),
          state TEXT NOT NULL CHECK (state IN ('pending','verified-absent','failed','indeterminate')),
          last_error TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (deletion_operation_id, opencode_session_id),
          UNIQUE (deletion_operation_id, voice_session_id, thread_generation)
        ) STRICT, WITHOUT ROWID;
CREATE INDEX deletion_operation_targets_state
          ON deletion_operation_targets(deletion_operation_id, state);
CREATE TABLE android_enrollment_tickets (
          ticket_hash TEXT PRIMARY KEY,
          origin TEXT NOT NULL,
          display_name TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
CREATE TABLE android_devices (
          device_id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          credential_hash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('active','revoked')),
          created_at TEXT NOT NULL,
          revoked_at TEXT
        ) STRICT;
CREATE INDEX android_devices_status
          ON android_devices(status, device_id);
CREATE INDEX sessions_android_device_id
          ON sessions(android_device_id, updated_at DESC);
CREATE TABLE client_deliveries (
          delivery_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          recipient_id TEXT NOT NULL,
          owner TEXT NOT NULL CHECK (owner IN ('desktop','android')),
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          cursor INTEGER NOT NULL CHECK (cursor > 0),
          kind TEXT NOT NULL CHECK (kind IN ('context_snapshot','voice_update_batch','late_outcome')),
          payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
          created_at TEXT NOT NULL,
          acknowledged_at TEXT,
          UNIQUE (session_id, recipient_id, connection_epoch, cursor)
        ) STRICT;
CREATE INDEX client_deliveries_pending
          ON client_deliveries(session_id, recipient_id, connection_epoch, cursor)
          WHERE acknowledged_at IS NULL;
CREATE TABLE client_delivery_receipts (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          recipient_id TEXT NOT NULL,
          owner TEXT NOT NULL CHECK (owner IN ('desktop','android')),
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          through_cursor INTEGER NOT NULL CHECK (through_cursor > 0),
          acknowledged_at TEXT NOT NULL,
          PRIMARY KEY (session_id, recipient_id, connection_epoch)
        ) STRICT, WITHOUT ROWID;
CREATE TABLE coordinator_report_terminal_dispositions (
          report_id TEXT PRIMARY KEY
            REFERENCES coordinator_worker_reports(report_id) ON DELETE CASCADE,
          reason TEXT NOT NULL CHECK (reason IN (
            'parent_terminal','binding_superseded','delivery_indeterminate','coalesced'
          )),
          fenced_at TEXT NOT NULL
        ) STRICT;
CREATE TABLE coordinator_parent_completion_deferrals (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          operator_session_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          deferred_at TEXT NOT NULL,
          PRIMARY KEY (session_id, task_id)
        ) STRICT;
CREATE TABLE coordinator_report_delivery_attempts (
          report_id TEXT PRIMARY KEY
            REFERENCES coordinator_worker_reports(report_id) ON DELETE CASCADE,
          state TEXT NOT NULL CHECK (state IN ('dispatching','indeterminate','consumed')),
          parent_event_sequence INTEGER CHECK (parent_event_sequence IS NULL OR parent_event_sequence >= 0),
          updated_at TEXT NOT NULL
        ) STRICT;
CREATE TABLE session_persona_snapshots (
          session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
          persona_id TEXT NOT NULL,
          persona_revision INTEGER NOT NULL CHECK (persona_revision >= 1),
          package_hash TEXT NOT NULL CHECK (length(package_hash) = 64),
          snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
          created_at TEXT NOT NULL
        ) STRICT;
CREATE INDEX sessions_android_device_updated_session
          ON sessions(android_device_id, updated_at DESC, session_id DESC);
CREATE TABLE display_assets (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          id TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL,
          PRIMARY KEY (session_id, id)
        ) STRICT;
CREATE TABLE android_handoff_tokens (
            device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id) ON DELETE CASCADE,
            token TEXT NOT NULL UNIQUE
          , walking_directions INTEGER NOT NULL DEFAULT 1
                CHECK (walking_directions IN (0,1))) STRICT;
CREATE TABLE android_handoffs (
            id TEXT PRIMARY KEY,
            device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
            action_json TEXT NOT NULL, expires_at INTEGER NOT NULL,
            acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0,1))
          ) STRICT;
CREATE INDEX android_handoffs_expiry ON android_handoffs(expires_at);
CREATE TABLE problem_reports (
            report_key TEXT PRIMARY KEY,
            request_hash TEXT NOT NULL,
            session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
            context_start INTEGER NOT NULL,
            through_sequence INTEGER NOT NULL,
            operator_thread TEXT,
            captured_at TEXT NOT NULL,
            receipt_json TEXT
          ) STRICT;
CREATE TABLE operator_thread_bindings (
          voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
          context_epoch INTEGER NOT NULL CHECK (context_epoch > 0),
          opencode_session_id TEXT UNIQUE,
          directory TEXT,
          agent TEXT,
          provider_id TEXT,
          model_id TEXT,
          variant TEXT,
          status TEXT NOT NULL CHECK (status IN ('active','superseded')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          context_start_sequence INTEGER CHECK (
            context_start_sequence IS NULL OR context_start_sequence >= 0
          ), driver TEXT NOT NULL DEFAULT 't3' CHECK (driver IN ('t3', 'brain')), lane TEXT NOT NULL DEFAULT 'work' CHECK (lane IN ('chat', 'work')), origin TEXT
        CHECK (origin IN ('session', 'reset', 'unlock', 'move', 'model', 'chat')), predecessor INTEGER
        CHECK (predecessor < thread_generation),
          PRIMARY KEY (voice_session_id, thread_generation),
          UNIQUE (voice_session_id, context_epoch),
          CHECK (
            (opencode_session_id IS NULL AND directory IS NULL AND agent IS NULL AND
             provider_id IS NULL AND model_id IS NULL AND variant IS NULL) OR
            (opencode_session_id IS NOT NULL AND directory IS NOT NULL AND agent IS NOT NULL AND
             provider_id IS NOT NULL AND model_id IS NOT NULL AND variant IS NOT NULL)
          )
        ) STRICT;
CREATE TABLE "task_dispatches" (
          command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          instruction TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('queued','pending','dispatching','active','indeterminate','completed','failed','cancelled')),
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          transcript_tail_json TEXT
            CHECK (transcript_tail_json IS NULL OR json_valid(transcript_tail_json)),
          queued_at TEXT, quarantined_session_id TEXT
              REFERENCES legacy_operator_quarantine(session_id) ON DELETE SET NULL
              CHECK (quarantined_session_id = session_id), lane TEXT NOT NULL DEFAULT 'work' CHECK (lane IN ('chat', 'work')),
          CHECK (state <> 'queued' OR queued_at IS NOT NULL)
        ) STRICT;
CREATE INDEX task_dispatches_session ON task_dispatches(session_id);
CREATE TABLE operator_followup_sends (
            command_id TEXT PRIMARY KEY,
            task_command_id TEXT NOT NULL REFERENCES task_dispatches(command_id) ON DELETE CASCADE
          ) STRICT;
CREATE TABLE operator_interrupts (
            command_id TEXT PRIMARY KEY,
            task_command_id TEXT NOT NULL,
            target_json TEXT NOT NULL,
            stop_thread INTEGER NOT NULL
          ) STRICT;
CREATE TABLE watch_rules (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      rule_json TEXT NOT NULL
    ) STRICT;
CREATE TABLE watch_events (
      seq INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      subject_id TEXT,
      received_at INTEGER NOT NULL,
      alert INTEGER NOT NULL,
      coalesced INTEGER NOT NULL,
      unread INTEGER,
      event_json TEXT
    ) STRICT;
CREATE INDEX watch_events_retention ON watch_events (alert, seq);
CREATE INDEX watch_events_coalescing
      ON watch_events (source, subject_id, received_at)
      WHERE alert = 1 AND subject_id IS NOT NULL;
CREATE TABLE watch_event_claims (
      event_id TEXT PRIMARY KEY,
      digest TEXT NOT NULL,
      token TEXT NOT NULL,
      owner TEXT NOT NULL CHECK (json_valid(owner)),
      claimed_at INTEGER NOT NULL
    ) STRICT;
CREATE TABLE "routines" (
            routine_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('once', 'recurring')),
            title TEXT NOT NULL,
            timezone TEXT NOT NULL,
            run_at INTEGER,
            cron TEXT,
            missed_run_policy TEXT CHECK (missed_run_policy IN ('coalesce', 'skip', 'run_once')),
            next_due_at INTEGER,
            client_request_id TEXT UNIQUE,
            created_at INTEGER NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
            run_count INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
            last_fired_at INTEGER, paused_at INTEGER, action TEXT CHECK (action IS NULL OR json_valid(action)), paused_by_run TEXT,
            CHECK (
              (kind = 'once' AND run_at IS NOT NULL AND cron IS NULL AND missed_run_policy IS NULL)
              OR (kind = 'recurring' AND run_at IS NULL AND cron IS NOT NULL
                  AND missed_run_policy IS NOT NULL)
            )
          ) STRICT;
CREATE TABLE "routine_runs" (
            run_id TEXT PRIMARY KEY,
            routine_id TEXT NOT NULL REFERENCES routines(routine_id) ON DELETE CASCADE,
            occurrence_key TEXT NOT NULL,
            due_at INTEGER NOT NULL,
            slot_count INTEGER NOT NULL DEFAULT 1 CHECK (slot_count >= 1),
            slot_count_lower_bound INTEGER NOT NULL DEFAULT 0
              CHECK (slot_count_lower_bound IN (0, 1)),
            state TEXT NOT NULL CHECK (state IN ('claimed', 'completed', 'skipped')),
            claimed_at INTEGER NOT NULL,
            completed_at INTEGER,
            UNIQUE (routine_id, occurrence_key)
          ) STRICT;
CREATE TABLE "reminder_items" (
            run_id TEXT PRIMARY KEY REFERENCES routine_runs(run_id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            timezone TEXT NOT NULL,
            fired_at INTEGER NOT NULL,
            overdue INTEGER NOT NULL CHECK (overdue IN (0, 1)),
            missed_slots INTEGER NOT NULL CHECK (missed_slots >= 0),
            missed_slots_lower_bound INTEGER NOT NULL DEFAULT 0
              CHECK (missed_slots_lower_bound IN (0, 1)),
            acknowledged_at INTEGER
          ) STRICT;
CREATE INDEX routines_next_due ON routines(next_due_at) WHERE next_due_at IS NOT NULL;
CREATE TABLE reminder_request_tombstones (
            client_request_id TEXT PRIMARY KEY,
            routine_id TEXT NOT NULL,
            cancelled_at INTEGER NOT NULL
          ) STRICT;
CREATE TABLE daemon_tool_approvals (
      seq INTEGER PRIMARY KEY,
      approval_id TEXT NOT NULL UNIQUE,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'removed', 'absent', 'denied', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      rule_hash TEXT
    ) STRICT;
CREATE INDEX daemon_tool_approvals_dispatch
      ON daemon_tool_approvals (dispatch_id, seq);
CREATE INDEX daemon_tool_approvals_session
      ON daemon_tool_approvals (session_id);
CREATE TABLE portable_mcp_grants (
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      id TEXT NOT NULL,
      transport_revision TEXT NOT NULL,
      tools_revision TEXT,
      invalidated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (plugin, server)
    );
CREATE TABLE brain_transcript_entries (
      voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      capture_role TEXT CHECK (capture_role IN ('user', 'assistant')),
      capture_text TEXT,
      committed_at TEXT NOT NULL,
      PRIMARY KEY (voice_session_id, thread_generation, sequence),
      CHECK ((capture_role IS NULL) = (capture_text IS NULL))
    ) STRICT;
CREATE TABLE hindsight_capture_policy (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      destination TEXT
    ) STRICT;
CREATE TABLE hindsight_capture_cursors (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      PRIMARY KEY (session_id, thread_generation)
    ) STRICT;
CREATE TABLE hindsight_retain_receipts (
      request_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      origin TEXT NOT NULL CHECK (origin IN ('capture', 'tool')),
      document_id TEXT NOT NULL,
      destination TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('reserved', 'completed', 'unavailable', 'retain-unconfirmed'))
    ) STRICT;
CREATE INDEX hindsight_retain_receipts_session
      ON hindsight_retain_receipts (session_id);
CREATE TABLE routine_executions (
      run_id TEXT PRIMARY KEY REFERENCES routine_runs(run_id),
      routine_id TEXT NOT NULL REFERENCES routines(routine_id),
      title TEXT NOT NULL,
      executor TEXT NOT NULL,
      action_json TEXT NOT NULL CHECK (json_valid(action_json)),
      due_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN
        ('claimed', 'starting', 'running', 'indeterminate', 'completed', 'failed')),
      ref TEXT,
      error TEXT,
      claimed_at INTEGER NOT NULL,
      started_at INTEGER,
      settled_at INTEGER
    , owner TEXT CHECK (owner IS NULL OR json_valid(owner)), interrupted_at INTEGER) STRICT;
CREATE UNIQUE INDEX routine_executions_one_open ON routine_executions(routine_id)
      WHERE state IN ('claimed', 'starting', 'running', 'indeterminate');
CREATE TABLE routine_transcript_entries (
      run_id TEXT NOT NULL REFERENCES routine_executions(run_id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      PRIMARY KEY (run_id, sequence)
    ) STRICT;
CREATE TABLE daemon_drafts (
      seq INTEGER PRIMARY KEY,
      draft_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      revision_hash TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      recipient_name TEXT NOT NULL,
      recipient_address TEXT NOT NULL,
      subject TEXT,
      body TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'sent', 'cancelled', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      message_ref TEXT,
      UNIQUE (draft_id, revision)
    ) STRICT;
CREATE INDEX daemon_drafts_dispatch ON daemon_drafts (dispatch_id, seq);
CREATE INDEX daemon_drafts_session ON daemon_drafts (session_id, owner_id, seq);
CREATE TABLE quiet_prep_failovers (
      claim_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      provider_call_id TEXT NOT NULL,
      connection_epoch INTEGER NOT NULL,
      primary_provider TEXT NOT NULL CHECK (primary_provider IN ('openai-codex', 'ollama-cloud', 'anthropic')),
      route TEXT NOT NULL CHECK (route IN ('primary', 'fallback')),
      primary_reason TEXT CHECK (primary_reason IN ('credential-missing', 'credential-expired', 'credential-invalid', 'unreachable', 'policy')),
      fallback_provider TEXT CHECK (fallback_provider IN ('openai-codex', 'ollama-cloud', 'anthropic')),
      outcome TEXT CHECK (outcome IN ('accepted', 'completed', 'failed', 'refused', 'abandoned')),
      claimed_at INTEGER NOT NULL,
      routed_at INTEGER,
      settled_at INTEGER,
      UNIQUE (session_id, provider_call_id),
      CHECK ((route = 'fallback') = (fallback_provider IS NOT NULL)),
      CHECK (route = 'primary' OR primary_reason IS NOT NULL)
    ) STRICT;
CREATE TABLE daemon_reminder_creates (
      seq INTEGER PRIMARY KEY,
      approval_id TEXT NOT NULL UNIQUE,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      title TEXT NOT NULL,
      run_at INTEGER NOT NULL,
      timezone TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'created', 'elapsed', 'denied', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      reminder_id TEXT
    ) STRICT;
CREATE INDEX daemon_reminder_creates_dispatch
      ON daemon_reminder_creates (dispatch_id, seq);
CREATE INDEX daemon_reminder_creates_session
      ON daemon_reminder_creates (session_id, owner_id, seq);
CREATE TABLE task_effort_choices (
      command_id TEXT PRIMARY KEY REFERENCES task_dispatches(command_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved', 'chosen', 'none')),
      reason TEXT CHECK (reason IN ('failed', 'timeout', 'cancelled', 'unconfident', 'abandoned')),
      choice_name TEXT,
      model_id TEXT,
      effort TEXT CHECK (effort IN ('low', 'medium', 'high')),
      reserved_at INTEGER NOT NULL,
      settled_at INTEGER,
      CHECK ((state = 'none') = (reason IS NOT NULL)),
      CHECK ((state = 'chosen') = (choice_name IS NOT NULL AND model_id IS NOT NULL)),
      CHECK (state = 'chosen' OR effort IS NULL),
      CHECK ((state = 'reserved') = (settled_at IS NULL))
    ) STRICT;
CREATE TABLE "daemon_reminder_pauses" (
      seq INTEGER PRIMARY KEY,
      approval_id TEXT NOT NULL UNIQUE,
      dispatch_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      reminder_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('once', 'recurring')),
      timezone TEXT NOT NULL,
      cron TEXT,
      next_due_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'superseded', 'claimed', 'paused', 'moved', 'elapsed', 'stale', 'absent', 'denied', 'failed', 'indeterminate')),
      response_command_id TEXT UNIQUE,
      action TEXT NOT NULL DEFAULT 'pause' CHECK (action IN ('pause', 'move')),
      target_due_at INTEGER,
      CHECK ((action = 'move') = (target_due_at IS NOT NULL)),
      CHECK (action = 'move' OR status NOT IN ('moved', 'elapsed')),
      CHECK (action = 'pause' OR status != 'paused')
    ) STRICT;
CREATE INDEX daemon_reminder_pauses_dispatch ON daemon_reminder_pauses (dispatch_id, seq);
CREATE INDEX daemon_reminder_pauses_session
      ON daemon_reminder_pauses (session_id, owner_id, seq);
CREATE TABLE coding_worker_jobs (
      job_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL,
      namespace TEXT NOT NULL,
      project_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      thread_id TEXT,
      state TEXT NOT NULL
        CHECK (state IN ('launching', 'open', 'cancelling', 'stopped', 'manual')),
      send_id TEXT,
      send_text TEXT,
      delivery_unknown INTEGER NOT NULL DEFAULT 0 CHECK (delivery_unknown IN (0, 1)),
      created_at INTEGER NOT NULL, stock_full_access INTEGER NOT NULL
      DEFAULT 0 CHECK (stock_full_access IN (0, 1)), send_task TEXT, stop_id TEXT,
      CHECK ((send_id IS NULL) = (send_text IS NULL)),
      CHECK (state IN ('launching', 'stopped') OR thread_id IS NOT NULL),
      CHECK (state IN ('launching', 'open') OR send_id IS NULL)
    ) STRICT;
CREATE INDEX coding_worker_jobs_outstanding
      ON coding_worker_jobs (session_id) WHERE state IN ('launching', 'open', 'cancelling');
CREATE TABLE brain_learning_actions (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      dispatch_id TEXT NOT NULL REFERENCES task_dispatches(command_id) ON DELETE CASCADE,
      owner_hash TEXT NOT NULL, source_ref TEXT NOT NULL,
      action_id TEXT NOT NULL, tool TEXT NOT NULL,
      PRIMARY KEY (dispatch_id, action_id)
    ) STRICT, WITHOUT ROWID;
CREATE INDEX brain_learning_source ON brain_learning_actions(source_ref);
CREATE TABLE camera_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      camera_enabled INTEGER NOT NULL CHECK (camera_enabled IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
CREATE TABLE plugin_installations (
      plugin TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      permission_tier TEXT NOT NULL DEFAULT 'allow_low_risk'
        CHECK (permission_tier IN ('ask', 'allow_low_risk', 'full_access')),
      source_json TEXT,
      installed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
CREATE TABLE plugin_marketplaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      cached_catalog_json TEXT,
      refreshed_at TEXT
    , checked_at TEXT, check_error TEXT) STRICT;
CREATE TABLE portable_mcp_tool_cache (
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      tools_revision TEXT NOT NULL,
      catalog_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin, server)
    ) STRICT;
CREATE TABLE brain_subagents (
      agent_id TEXT PRIMARY KEY,
      voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
      agent_type TEXT NOT NULL CHECK (agent_type IN ('plugin', 'general')),
      task_name TEXT NOT NULL,
      plugins_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL
        CHECK (status IN ('idle', 'running', 'completed', 'failed', 'cancelled', 'closed', 'interrupted')),
      model_json TEXT NOT NULL,
      summary TEXT,
      last_error TEXT,
      loaded_skills_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      scratchpad_json TEXT NOT NULL DEFAULT '{}'
    ) STRICT;
CREATE TABLE brain_subagent_entries (
    agent_id TEXT NOT NULL REFERENCES brain_subagents(agent_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    capture_role TEXT CHECK (capture_role IN ('user', 'assistant')),
    capture_text TEXT,
    committed_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, sequence),
    CHECK ((capture_role IS NULL) = (capture_text IS NULL))
  ) STRICT;
CREATE TABLE brain_subagent_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES brain_subagents(agent_id) ON DELETE CASCADE,
    voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
CREATE INDEX brain_subagents_session_gen
    ON brain_subagents (voice_session_id, thread_generation, updated_at DESC);
CREATE INDEX brain_subagent_events_agent
    ON brain_subagent_events (agent_id, seq);
CREATE INDEX brain_subagent_events_session
    ON brain_subagent_events (voice_session_id, seq);
CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      voice_session_id TEXT,
      thread_id TEXT,
      surface TEXT NOT NULL CHECK (surface IN ('brain', 'subagent', 'compaction', 'routine', 'ephemeral')),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      served_model TEXT,
      provider_session_id TEXT,
      billing_mode TEXT NOT NULL CHECK (billing_mode IN ('api', 'subscription')),
      pricing_version TEXT NOT NULL,
      input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
      cached_input_tokens INTEGER NOT NULL CHECK (cached_input_tokens >= 0),
      cache_write_tokens INTEGER NOT NULL CHECK (cache_write_tokens >= 0),
      output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
      reasoning_tokens INTEGER NOT NULL CHECK (reasoning_tokens >= 0),
      total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
      cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
      stop_reason TEXT,
      aborted INTEGER NOT NULL DEFAULT 0 CHECK (aborted IN (0, 1)),
      failed INTEGER NOT NULL DEFAULT 0 CHECK (failed IN (0, 1)),
      created_at TEXT NOT NULL
    , logical_call_id TEXT, reported_cost_usd REAL CHECK (reported_cost_usd >= 0), request_id TEXT) STRICT;
CREATE INDEX usage_events_session_created ON usage_events (voice_session_id, created_at);
CREATE INDEX usage_events_created ON usage_events (created_at);
CREATE TABLE voice_call_usage (
      voice_session_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'openai',
      model TEXT NOT NULL DEFAULT 'gpt-live-1.2',
      pricing_version TEXT NOT NULL,
      seconds REAL NOT NULL DEFAULT 0 CHECK (seconds >= 0),
      active_seconds REAL NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
      paused_seconds REAL NOT NULL DEFAULT 0 CHECK (paused_seconds >= 0),
      video_active_seconds REAL NOT NULL DEFAULT 0 CHECK (video_active_seconds >= 0),
      cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, logical_call_id TEXT, reported_cost_usd REAL CHECK (reported_cost_usd >= 0),
      PRIMARY KEY (voice_session_id, provider_session_id)
    ) STRICT;
CREATE INDEX voice_call_usage_updated ON voice_call_usage (updated_at);
CREATE INDEX voice_call_usage_first_seen ON voice_call_usage (first_seen_at);
CREATE INDEX voice_call_usage_logical_call ON voice_call_usage (voice_session_id, logical_call_id);
CREATE INDEX usage_events_logical_call ON usage_events (voice_session_id, logical_call_id);
CREATE UNIQUE INDEX usage_events_request ON usage_events (provider, request_id);
CREATE TABLE phone_recording_choices (
      session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK (enabled IN (0,1))
    ) STRICT;
CREATE TABLE phone_line_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      inbound_persona_id TEXT NOT NULL,
      inbound_voice TEXT,
      outbound_persona_id TEXT NOT NULL,
      outbound_voice TEXT,
      marta_surname TEXT NOT NULL,
      kate_surname TEXT NOT NULL,
      owner_phone_numbers_json TEXT NOT NULL CHECK (json_valid(owner_phone_numbers_json)),
      owner_number_test_bypass INTEGER NOT NULL CHECK (owner_number_test_bypass IN (0, 1)),
      pa_calendar_name TEXT NOT NULL,
      pa_calendar_id TEXT,
      answer_ring_delay INTEGER NOT NULL CHECK (answer_ring_delay BETWEEN 0 AND 10),
      audio_backend TEXT NOT NULL DEFAULT 'auto' CHECK (audio_backend IN ('auto', 'native', 'vocalis')),
      full_line_device_id TEXT,
      outbound_companion_device_id TEXT,
      default_outbound_device_role TEXT NOT NULL DEFAULT 'auto' CHECK (default_outbound_device_role IN ('auto', 'full_line', 'outbound_companion')),
      allow_bluetooth_listen_in INTEGER NOT NULL DEFAULT 0 CHECK (allow_bluetooth_listen_in IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    , verify_owner_number INTEGER NOT NULL DEFAULT 0 CHECK (verify_owner_number IN (0, 1)), record_phone_calls INTEGER NOT NULL DEFAULT 0 CHECK (record_phone_calls IN (0, 1))) STRICT;
CREATE TABLE portable_mcp_event_cache (
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      events_revision TEXT NOT NULL,
      catalog_json TEXT NOT NULL CHECK (json_valid(catalog_json)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin, server)
    ) STRICT;
CREATE TABLE connector_event_subscriptions (
      id TEXT PRIMARY KEY,
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      event_name TEXT NOT NULL,
      arguments_json TEXT NOT NULL CHECK (json_valid(arguments_json)),
      canonical_args_key TEXT NOT NULL,
      callback_token TEXT NOT NULL UNIQUE,
      callback_url TEXT NOT NULL,
      secret TEXT NOT NULL,
      previous_secret TEXT,
      previous_secret_until_ms INTEGER,
      remote_subscription_id TEXT,
      state TEXT NOT NULL
        CHECK (state IN ('pending', 'active', 'degraded', 'paused', 'revoking')),
      ttl_ms INTEGER NOT NULL CHECK (ttl_ms > 0),
      refresh_before_ms INTEGER,
      hydration_mode TEXT NOT NULL DEFAULT 'read_only_summary'
        CHECK (hydration_mode IN ('pointer_only', 'read_only_summary')),
      delivery_action TEXT NOT NULL DEFAULT 'auto'
        CHECK (delivery_action IN ('auto', 'nudge', 'badge', 'silent')),
      instructions TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_event_at TEXT,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0)
    ) STRICT;
CREATE UNIQUE INDEX idx_connector_event_subs_active_key
      ON connector_event_subscriptions (plugin, server, event_name, canonical_args_key)
      WHERE state IN ('pending', 'active', 'degraded', 'paused');
CREATE INDEX idx_connector_event_subs_server
      ON connector_event_subscriptions (plugin, server);
CREATE INDEX idx_connector_event_subs_renewal
      ON connector_event_subscriptions (state, refresh_before_ms);
CREATE TABLE connector_event_receipts (
      subscription_id TEXT NOT NULL
        REFERENCES connector_event_subscriptions(id) ON DELETE CASCADE,
      webhook_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      received_at TEXT NOT NULL,
      dispatch_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (dispatch_state IN ('pending', 'dispatched', 'failed')),
      dispatch_error TEXT,
      dispatched_at TEXT,
      PRIMARY KEY (subscription_id, webhook_id)
    ) STRICT;
CREATE INDEX idx_connector_event_receipts_dispatch
      ON connector_event_receipts (dispatch_state, received_at);
CREATE INDEX idx_connector_event_receipts_subscription
      ON connector_event_receipts (subscription_id, received_at);
CREATE TABLE context_pointers (
      pointer_id TEXT PRIMARY KEY,
      parent_session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      provider_session_id TEXT,
      parent_pointer_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      open_loops_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(open_loops_json)),
      topics_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(topics_json)),
      state TEXT NOT NULL CHECK (state IN ('active', 'waiting', 'parked', 'completed', 'failed', 'cancelled')),
      forkable INTEGER NOT NULL DEFAULT 0 CHECK (forkable IN (0, 1)),
      trust TEXT NOT NULL CHECK (trust IN ('owner_memory', 'untrusted_external', 'fenced_phone_caller')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_touched_at TEXT NOT NULL,
      completed_at TEXT,
      kept_out INTEGER NOT NULL DEFAULT 0 CHECK (kept_out IN (0, 1))
    , sources TEXT CHECK (sources IS NULL OR json_valid(sources))) STRICT;
CREATE UNIQUE INDEX idx_context_pointers_ref
      ON context_pointers (parent_session_id, kind, ref_id);
CREATE INDEX idx_context_pointers_parent_touched
      ON context_pointers (parent_session_id, last_touched_at DESC, updated_at DESC);
CREATE INDEX idx_context_pointers_provider_session
      ON context_pointers (provider_session_id)
      WHERE provider_session_id IS NOT NULL;
CREATE INDEX idx_context_pointers_kind_ref
      ON context_pointers (kind, ref_id);
CREATE INDEX idx_context_pointers_parent_pointer
      ON context_pointers (parent_session_id, parent_pointer_id)
      WHERE parent_pointer_id IS NOT NULL;
CREATE VIRTUAL TABLE context_pointers_fts USING fts5(
      pointer_id UNINDEXED,
      parent_session_id UNINDEXED,
      title,
      summary,
      open_loops_text,
      topics_text,
      ref_id,
      tokenize = 'unicode61 remove_diacritics 2'
    );
CREATE TRIGGER trg_context_pointers_fts_ai
    AFTER INSERT ON context_pointers WHEN NEW.kind <> 'archived_session'
    BEGIN
      INSERT INTO context_pointers_fts (
        rowid, pointer_id, parent_session_id, title, summary, open_loops_text, topics_text, ref_id
      ) VALUES (
        NEW.rowid,
        NEW.pointer_id,
        NEW.parent_session_id,
        NEW.title,
        NEW.summary,
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.open_loops_json)), ''),
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.topics_json)), ''),
        NEW.ref_id
      );
    END;
CREATE TRIGGER trg_context_pointers_fts_au
    AFTER UPDATE OF pointer_id, parent_session_id, title, summary, open_loops_json, topics_json, ref_id ON context_pointers
    WHEN NEW.kind <> 'archived_session'
    BEGIN
      DELETE FROM context_pointers_fts WHERE rowid = OLD.rowid;
      INSERT INTO context_pointers_fts (
        rowid, pointer_id, parent_session_id, title, summary, open_loops_text, topics_text, ref_id
      ) VALUES (
        NEW.rowid,
        NEW.pointer_id,
        NEW.parent_session_id,
        NEW.title,
        NEW.summary,
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.open_loops_json)), ''),
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.topics_json)), ''),
        NEW.ref_id
      );
    END;
CREATE TRIGGER trg_context_pointers_fts_ad
    AFTER DELETE ON context_pointers
    BEGIN
      DELETE FROM context_pointers_fts WHERE rowid = OLD.rowid;
    END;
CREATE TABLE phone_errands (
      errand_id TEXT PRIMARY KEY,
      originating_session_id TEXT NOT NULL,
      venue_name TEXT NOT NULL,
      normalized_phone TEXT NOT NULL,
      alternate_phones_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(alternate_phones_json)),
      goal TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'pending_dial',
        'dialing',
        'active',
        'awaiting_venue_callback',
        'awaiting_owner_input',
        'scheduled_retry',
        'confirmed',
        'partial',
        'declined',
        'uncertain',
        'unanswered',
        'cancelled',
        'failed'
      )),
      outcome_classification TEXT CHECK (
        outcome_classification IS NULL OR outcome_classification IN (
          'confirmed',
          'partial',
          'pending_callback',
          'uncertain',
          'declined',
          'unanswered',
          'escalated',
          'failed'
        )
      ),
      brief_json TEXT CHECK (brief_json IS NULL OR json_valid(brief_json)),
      policy_json TEXT CHECK (policy_json IS NULL OR json_valid(policy_json)),
      accepted_terms_json TEXT CHECK (accepted_terms_json IS NULL OR json_valid(accepted_terms_json)),
      pending_question TEXT,
      callback_expected_until TEXT,
      callback_window_text TEXT,
      now_followup_id TEXT,
      now_followup_section TEXT CHECK (
        now_followup_section IS NULL OR now_followup_section IN (
          'Needs review',
          'Assistant Tasks',
          'Waiting'
        )
      ),
      calendar_event_id TEXT,
      commitment_locked INTEGER NOT NULL DEFAULT 0 CHECK (commitment_locked IN (0, 1)),
      retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
      next_retry_at TEXT,
      active_phone_session_id TEXT,
      last_escalation_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    , answered_card_id TEXT, phone_role TEXT) STRICT;
CREATE INDEX phone_errands_phone_state_idx
      ON phone_errands (normalized_phone, state);
CREATE INDEX phone_errands_state_retry_idx
      ON phone_errands (state, next_retry_at);
CREATE INDEX phone_errands_state_callback_idx
      ON phone_errands (state, callback_expected_until);
CREATE TABLE phone_errand_attempts (
      attempt_id TEXT PRIMARY KEY,
      errand_id TEXT NOT NULL REFERENCES phone_errands(errand_id) ON DELETE CASCADE,
      direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
      phone_session_id TEXT,
      caller_number_normalized TEXT,
      match_confidence TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      connected INTEGER NOT NULL DEFAULT 0 CHECK (connected IN (0, 1)),
      outcome_classification TEXT CHECK (
        outcome_classification IS NULL OR outcome_classification IN (
          'confirmed',
          'partial',
          'pending_callback',
          'uncertain',
          'declined',
          'unanswered',
          'escalated',
          'failed'
        )
      ),
      extracted_facts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(extracted_facts_json)),
      scrubbed_summary TEXT,
      wrapup_completed INTEGER NOT NULL DEFAULT 0 CHECK (wrapup_completed IN (0, 1)),
      created_at TEXT NOT NULL
    , pending_outcome_json TEXT, ending_json TEXT) STRICT;
CREATE INDEX phone_errand_attempts_errand_idx
      ON phone_errand_attempts (errand_id, started_at);
CREATE INDEX phone_errand_attempts_session_idx
      ON phone_errand_attempts (phone_session_id);
CREATE TABLE phone_errand_effects (
      effect_key TEXT PRIMARY KEY,
      errand_id TEXT NOT NULL REFERENCES phone_errands(errand_id) ON DELETE CASCADE,
      effect_type TEXT NOT NULL CHECK (effect_type IN (
        'owner_chat_notify',
        'now_followup_open',
        'now_followup_close',
        'calendar_upsert',
        'hindsight_retain',
        'inbox_upsert',
        'retry_dial',
        'alternate_venue_dial',
        'commitment_commit'
      )),
      status TEXT NOT NULL CHECK (status IN ('claimed', 'completed', 'failed')),
      external_ref TEXT,
      payload_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT
    ) STRICT;
CREATE INDEX phone_errand_effects_errand_type_idx
      ON phone_errand_effects (errand_id, effect_type);
CREATE TABLE phone_inbox_items (
      item_id TEXT PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN (
        'call_summary',
        'errand_update',
        'owner_decision',
        'callback_update',
        'device_health',
        'auth_alert',
        'whatsapp',
        'job_result'
      )),
      priority TEXT NOT NULL CHECK (priority IN ('critical', 'high', 'normal', 'quiet')),
      state TEXT NOT NULL CHECK (state IN ('unread', 'read', 'acted', 'dismissed', 'expired')),
      errand_id TEXT REFERENCES phone_errands(errand_id) ON DELETE SET NULL,
      session_id TEXT,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      reviewed_at TEXT
    ) STRICT;
CREATE INDEX phone_inbox_items_state_updated_idx
      ON phone_inbox_items (state, updated_at DESC);
CREATE INDEX phone_inbox_items_expires_idx
      ON phone_inbox_items (expires_at);
CREATE TABLE phone_decision_cards (
      card_id TEXT PRIMARY KEY,
      errand_id TEXT REFERENCES phone_errands(errand_id) ON DELETE SET NULL,
      session_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'expired', 'superseded')),
      single_use_nonce TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      answer_json TEXT CHECK (answer_json IS NULL OR json_valid(answer_json)),
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      answered_at TEXT
    , useful_until TEXT) STRICT;
CREATE INDEX phone_decision_cards_errand_state_idx
      ON phone_decision_cards (errand_id, state);
CREATE INDEX phone_decision_cards_session_state_idx
      ON phone_decision_cards (session_id, state);
CREATE INDEX phone_decision_cards_expires_idx
      ON phone_decision_cards (expires_at);
CREATE TABLE phone_auth_throttle (
  scope_key TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL CHECK (window_started_at >= 0),
  failed_attempts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(failed_attempts_json)),
  cooldown_until INTEGER CHECK (cooldown_until IS NULL OR cooldown_until >= 0),
  total_lockouts INTEGER NOT NULL DEFAULT 0 CHECK (total_lockouts >= 0),
  last_alert_at INTEGER CHECK (last_alert_at IS NULL OR last_alert_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;
CREATE TABLE standing_instructions (
      id TEXT PRIMARY KEY, text TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL,
      created_by TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
CREATE TABLE standing_instruction_changes (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('add', 'update', 'delete')), rule_id TEXT NOT NULL
    ) STRICT;
CREATE TABLE standing_instruction_words (
      rule_id TEXT NOT NULL, at TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, PRIMARY KEY (rule_id, at, event_id)
    ) STRICT;
CREATE TRIGGER standing_instruction_words_deleted
      AFTER DELETE ON standing_instruction_words
      BEGIN DELETE FROM standing_instruction_words WHERE rule_id = OLD.rule_id AND at = OLD.at; END;
CREATE TABLE standing_instruction_refusals (
      rule_id TEXT NOT NULL, request_id TEXT NOT NULL, at TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, PRIMARY KEY (rule_id, session_id, event_id)
    ) STRICT;
CREATE TRIGGER standing_instruction_refusals_deleted
      AFTER DELETE ON standing_instruction_refusals
      BEGIN DELETE FROM standing_instruction_refusals WHERE request_id = OLD.request_id; END;
CREATE TABLE whatsapp_subscription_defaults (
            event_name TEXT PRIMARY KEY
          ) STRICT;
CREATE TABLE whatsapp_deliveries (
            item_id TEXT PRIMARY KEY,
            chat_key TEXT,
            message_ms INTEGER,
            expires_ms INTEGER NOT NULL
          ) STRICT;
CREATE INDEX whatsapp_deliveries_chat ON whatsapp_deliveries(chat_key, message_ms);
CREATE INDEX whatsapp_deliveries_expiry ON whatsapp_deliveries(expires_ms);
CREATE TABLE hindsight_owner_card (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            scope TEXT NOT NULL,
            entries TEXT NOT NULL CHECK (json_valid(entries))
          ) STRICT;
CREATE TABLE legacy_operator_quarantine (
            session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
            reason TEXT NOT NULL,
            settling INTEGER NOT NULL CHECK (settling IN (0, 1))
          ) STRICT;
CREATE TABLE plugin_updates (
      plugin TEXT PRIMARY KEY,
      applied_json TEXT CHECK (applied_json IS NULL OR json_valid(applied_json)),
      pending_json TEXT CHECK (pending_json IS NULL OR json_valid(pending_json))
    ) STRICT;
CREATE TABLE plugin_replacements (
      plugin TEXT PRIMARY KEY,
      backup TEXT NOT NULL
    ) STRICT;
CREATE TABLE job_alerts (
      task_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      asked_sequence INTEGER NOT NULL DEFAULT 0,
      seen_sequence INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    , told_at TEXT, rules TEXT) STRICT;
CREATE TABLE "phone_inbox_notifications" (
            device_id TEXT NOT NULL,
            entry_key TEXT NOT NULL,
            posted_at TEXT NOT NULL,
            PRIMARY KEY (device_id, entry_key)
          ) STRICT;
CREATE TABLE removed_attachments (id TEXT PRIMARY KEY) STRICT;
CREATE TABLE "operator_runtime_state" (
        lane TEXT PRIMARY KEY CHECK (lane IN ('chat', 'work')),
        settling INTEGER NOT NULL CHECK (settling IN (0, 1)),
        settling_session_id TEXT
      ) STRICT;
CREATE UNIQUE INDEX task_dispatches_one_nonterminal ON task_dispatches (lane)
      WHERE quarantined_session_id IS NULL
        AND state IN ('pending', 'dispatching', 'active', 'indeterminate');
CREATE INDEX task_dispatches_chat ON task_dispatches (session_id, task_id)
      WHERE lane = 'chat';
CREATE UNIQUE INDEX operator_thread_bindings_one_active
      ON operator_thread_bindings (voice_session_id, lane) WHERE status = 'active';
CREATE TABLE phone_pairings (
            device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id),
            phone_key TEXT,
            can_call INTEGER NOT NULL,
            pending INTEGER NOT NULL DEFAULT 0
          ) STRICT;
CREATE TABLE phone_work_owners (
            session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
            work_owner_id TEXT NOT NULL
          ) STRICT;
CREATE TABLE conversations (
      conversation_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
CREATE UNIQUE INDEX conversations_one_main
      ON conversations (kind) WHERE kind = 'main';
CREATE TRIGGER conversations_main_stays BEFORE DELETE ON conversations
      WHEN OLD.kind = 'main'
      BEGIN SELECT RAISE(ABORT, 'The main conversation cannot be deleted'); END;
CREATE TRIGGER conversations_main_keeps_identity
      BEFORE UPDATE OF conversation_id, kind ON conversations
      WHEN OLD.kind = 'main'
        AND (NEW.kind <> OLD.kind OR NEW.conversation_id <> OLD.conversation_id)
      BEGIN SELECT RAISE(ABORT, 'The main conversation cannot be replaced'); END;
CREATE TABLE conversation_legs (
      session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id),
      kind TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      cleared_at TEXT NOT NULL DEFAULT '',
      cleared_through_sequence INTEGER NOT NULL DEFAULT 0 CHECK (cleared_through_sequence >= 0),
      withheld INTEGER NOT NULL DEFAULT 0 CHECK (withheld IN (0, 1)),
      -- The last event that the pointer of an archived session was written from.
      archived_through_sequence INTEGER NOT NULL DEFAULT 0,
      -- A hash of the replies that the archive holds back from its readers, if it holds any back.
      archived_held_back TEXT NOT NULL DEFAULT ''
    ) STRICT;
CREATE INDEX conversation_legs_conversation
      ON conversation_legs (conversation_id, session_id);
CREATE TABLE work_sources (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      source TEXT NOT NULL,
      -- 1 while it is not known whether the work received the instruction of that task.
      uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1)),
      PRIMARY KEY (session_id, kind, ref_id, source)
    ) STRICT, WITHOUT ROWID;
CREATE INDEX work_sources_source ON work_sources (session_id, source);
CREATE INDEX session_events_history
      ON session_events (created_at, session_id, sequence)
      WHERE event_type IN ('UserTurnFinal', 'AssistantTurnFinal', 'TaskAccepted', 'TaskDisplay', 'TaskQuestion', 'TaskApprovalRequired', 'TaskCompleted');
CREATE INDEX session_events_kept_out
      ON session_events (session_id, json_extract(envelope_json, '$.taskId'))
      WHERE json_extract(envelope_json, '$.ingestionPolicy') = 'exclude';
CREATE INDEX idx_context_pointers_touched
      ON context_pointers (last_touched_at DESC);
CREATE INDEX idx_context_pointers_open
      ON context_pointers (last_touched_at DESC) WHERE state IN ('active', 'waiting');
CREATE INDEX idx_context_pointers_folded_id
      ON context_pointers (LOWER(pointer_id));
CREATE INDEX idx_context_pointers_folded_ref
      ON context_pointers (LOWER(ref_id));
CREATE INDEX idx_context_pointers_child
      ON context_pointers (parent_pointer_id) WHERE parent_pointer_id IS NOT NULL;
CREATE TABLE leg_reads (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    -- A Brain thread, or 'subagent:<id>' or 't3_thread:<id>' for what it gave to such work.
    thread_id TEXT NOT NULL,
    -- The last record of the thread before it first opened this. Work counts from its beginning.
    after_sequence INTEGER NOT NULL,
    source_session_id TEXT NOT NULL,
    pointer_id TEXT NOT NULL,
    -- 1 while it is not known whether the work received the instruction.
    uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1)),
    PRIMARY KEY (thread_id, source_session_id, pointer_id)
  ) STRICT, WITHOUT ROWID;
CREATE INDEX leg_reads_source ON leg_reads (source_session_id);
CREATE INDEX leg_reads_pointer ON leg_reads (pointer_id);
CREATE INDEX leg_reads_session ON leg_reads (session_id);
CREATE VIRTUAL TABLE archived_transcripts USING fts5(
      session_id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2'
    );
CREATE TABLE source_labels (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- A task or spoken turn, by the ID that work_sources has for it, or one of the names below.
      source TEXT NOT NULL,
      -- As JSON. Without a row it is unknown, as before there were labels.
      labels TEXT NOT NULL CHECK (json_valid(labels)),
      PRIMARY KEY (session_id, source)
    ) STRICT, WITHOUT ROWID;
CREATE TABLE hindsight_speech_positions (
      session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      user_through INTEGER NOT NULL,
      assistant_through INTEGER NOT NULL CHECK (assistant_through <= user_through)
    ) STRICT;
CREATE TABLE hindsight_call_limits (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The connection on which it came up, or the ID of the call. It holds for the whole call.
      provider_session_id TEXT NOT NULL,
      -- 'context': the call was given something that may not be named. 'unrecorded': it was given
      -- something from before sources were recorded, which only memory has to leave out. 'reset': it
      -- still knows what was cleared, so the owner's words stay out too. Older screen judgments
      -- can also have a row by turn ID. Existing limits still apply.
      cause TEXT NOT NULL,
      -- The last event before it came up.
      after_sequence INTEGER NOT NULL,
      PRIMARY KEY (session_id, provider_session_id, cause)
    ) STRICT, WITHOUT ROWID;
CREATE TABLE call_told (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- The whole call, over all its connections. Until it is accepted, the ID of what it is offered.
      call_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      -- A pointer, or the words that a name from 'said:' stands for. Empty for the session as a
      -- whole, where nothing says which part of it.
      pointer_id TEXT NOT NULL,
      -- The last event of the session of the call before it was first told this.
      after_sequence INTEGER NOT NULL,
      -- 1 while it is not known whether the work that it had this from had it itself.
      uncertain INTEGER NOT NULL CHECK (uncertain IN (0, 1)),
      PRIMARY KEY (session_id, call_id, source_session_id, pointer_id)
    ) STRICT, WITHOUT ROWID;
CREATE INDEX call_told_source ON call_told (source_session_id);
CREATE INDEX call_told_pointer ON call_told (pointer_id);
CREATE INDEX voice_call_usage_call
      ON voice_call_usage (voice_session_id, COALESCE(logical_call_id, provider_session_id));
CREATE TABLE objectives (
      -- Also the ID of its own session, which is a leg of the main conversation.
      objective_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK (state IN ('active', 'waiting', 'done', 'stopped')),
      next_wake_at TEXT,
      updated_at TEXT NOT NULL,
      body TEXT NOT NULL CHECK (json_valid(body)),
      -- An open one always goes on at some time, or says what it waits for.
      CHECK (state <> 'active' OR next_wake_at IS NOT NULL),
      CHECK (state <> 'waiting' OR COALESCE(json_extract(body, '$.waitingFor.text'), '') <> ''),
      CHECK (state NOT IN ('done', 'stopped') OR next_wake_at IS NULL)
    ) STRICT;
CREATE TABLE objective_turns (
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, turn_id, objective_id)
    ) STRICT, WITHOUT ROWID;
CREATE INDEX objective_turns_objective ON objective_turns (objective_id);
CREATE TABLE phone_readings (
            device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('calendar', 'location')),
            revision INTEGER NOT NULL,
            reading TEXT,
            can_refresh INTEGER NOT NULL,
            PRIMARY KEY (device_id, kind)
          ) STRICT;
CREATE TABLE phone_text_access (
      device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('on', 'off', 'notAllowed')),
      codes_held_back INTEGER NOT NULL,
      since TEXT
    ) STRICT;
CREATE TABLE phone_texts (
      arrival INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      id INTEGER NOT NULL,
      address TEXT NOT NULL,
      text TEXT NOT NULL,
      number TEXT,
      sim TEXT,
      UNIQUE (device_id, at, id)
    ) STRICT;
CREATE TABLE phone_contacts (
      device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('on', 'off', 'notAllowed')),
      version TEXT,
      read_at TEXT,
      contacts TEXT CHECK (contacts IS NULL OR json_valid(contacts))
    ) STRICT;
CREATE TABLE requests (
      request_id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
      line TEXT NOT NULL CHECK (line IN ('chat', 'call', 'phone', 'app')),
      is_verified INTEGER NOT NULL CHECK (is_verified IN (0, 1)),
      -- These four are empty and nothing reads them. They can go with the next change of the schema.
      request TEXT,
      kind TEXT CHECK (kind IN ('errand', 'question', 'preference')),
      after TEXT CHECK (json_valid(after)),
      to_make TEXT CHECK (to_make IN ('draft', 'reminder', 'rule')),
      created_at TEXT NOT NULL
    ) STRICT;
CREATE INDEX requests_session ON requests (session_id);
CREATE TABLE request_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL REFERENCES requests(request_id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      ref_session TEXT,
      -- The plugin that has a draft, or the watch that news is from.
      place TEXT,
      -- The owner's turn that asked for a change or a stop.
      turn TEXT,
      -- The words of a draft as it was saved, or how work ended and what it said then.
      content TEXT CHECK (json_valid(content)),
      -- Empty, and nothing reads it. It can go with the next change of the schema.
      withdrawal TEXT CHECK (json_valid(withdrawal)),
      created_at TEXT NOT NULL
    ) STRICT;
CREATE INDEX request_events_request ON request_events (request_id, seq);
CREATE INDEX request_events_ref ON request_events (ref_kind, ref_id);
CREATE INDEX task_dispatches_task ON task_dispatches (task_id, session_id);
CREATE INDEX reminder_request_tombstones_routine
        ON reminder_request_tombstones (routine_id);
CREATE TABLE "attachments" (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL, connection_epoch INTEGER NOT NULL CHECK (connection_epoch > 0),
          filename TEXT NOT NULL, mime TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp','image/gif','image/avif','audio/wav','audio/mpeg','audio/ogg','audio/flac','audio/mp4','audio/webm','video/mp4','video/webm','video/ogg','video/quicktime','application/pdf','text/plain')),
          size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 9007199254740991),
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64), created_at INTEGER NOT NULL,
          bound_command_id TEXT, ordinal INTEGER CHECK (ordinal IS NULL OR (ordinal >= 0 AND ordinal < 5)),
          terminal_at INTEGER,
          CHECK ((bound_command_id IS NULL AND ordinal IS NULL) OR (bound_command_id IS NOT NULL AND ordinal IS NOT NULL))
        ) STRICT;
CREATE UNIQUE INDEX attachment_command_order ON attachments(bound_command_id, ordinal) WHERE bound_command_id IS NOT NULL;
CREATE INDEX attachment_session ON attachments(session_id);
CREATE INDEX attachment_expiry ON attachments(bound_command_id, created_at);
CREATE TRIGGER attachment_removed AFTER DELETE ON attachments
            BEGIN INSERT OR IGNORE INTO removed_attachments (id) VALUES (OLD.id); END;
CREATE TABLE coding_job_starts (
      job_id TEXT PRIMARY KEY REFERENCES coding_worker_jobs(job_id) ON DELETE CASCADE,
      task TEXT NOT NULL, started_from TEXT NOT NULL, goal_id TEXT,
      check_finished INTEGER NOT NULL DEFAULT 0, stopping INTEGER NOT NULL DEFAULT 0
    ) STRICT;
CREATE TABLE coding_questions (
      dedupe_key TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES coding_worker_jobs(job_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, content TEXT NOT NULL, UNIQUE(job_id,request_id)
    ) STRICT;
CREATE INDEX coding_jobs_by_goal ON coding_job_starts(goal_id) WHERE goal_id IS NOT NULL;
CREATE TABLE t3_watches (
      thread_id TEXT PRIMARY KEY,
      label TEXT,
      once INTEGER NOT NULL CHECK (once IN (0, 1)),
      added_at TEXT NOT NULL,
      state_json TEXT
    ) STRICT;
CREATE TABLE card_waits (
        command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
        voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        agents TEXT NOT NULL,
        state TEXT NOT NULL,
        prompt TEXT
      ) STRICT;
CREATE INDEX card_waits_session ON card_waits (voice_session_id);
CREATE TABLE own_card_waits (
        command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
        voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        agents TEXT NOT NULL,
        state TEXT NOT NULL,
        prompt TEXT
      ) STRICT;
CREATE INDEX own_card_waits_session ON own_card_waits (voice_session_id);
CREATE TABLE phone_appointments (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      change TEXT CHECK (change IS NULL OR json_valid(change)),
      state TEXT NOT NULL CHECK (state IN ('waiting', 'sent', 'withdrawn'))
    ) STRICT;
CREATE TABLE phone_file_access (
      device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      photos TEXT NOT NULL CHECK (photos IN ('on', 'off', 'notAllowed', 'selected')),
      files TEXT NOT NULL CHECK (files IN ('on', 'off', 'notAllowed')),
      commands INTEGER
    ) STRICT;
CREATE TABLE plugin_recipients (
      plugin TEXT NOT NULL,
      name TEXT NOT NULL,
      address TEXT NOT NULL,
      -- The name that the plugin showed for the address then.
      shown_name TEXT,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (plugin, name, address)
    ) STRICT;
CREATE TABLE own_writing (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
CREATE TABLE objective_receipts (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      receipt_id TEXT NOT NULL, evidence_id TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1,
      chat_id TEXT, message_id TEXT, fallback TEXT, explain INTEGER NOT NULL, lead TEXT, passed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (objective_id, receipt_id)
    ) STRICT;
CREATE INDEX pending_objective_receipts ON objective_receipts(objective_id) WHERE pending=1;
CREATE TABLE objective_owner_revisions (
      objective_id TEXT PRIMARY KEY REFERENCES objectives(objective_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL
    ) STRICT;
CREATE TABLE objective_context_turns (
      session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, turn_id, objective_id)
    ) STRICT, WITHOUT ROWID;
CREATE TABLE objective_messages (
      attempt TEXT PRIMARY KEY, proposal TEXT NOT NULL UNIQUE, request TEXT NOT NULL, objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      started_ms INTEGER NOT NULL, chat_id TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL, after_id TEXT,
      payment TEXT, state TEXT NOT NULL CHECK(state IN ('checking','sent','failed'))
    ) STRICT;
CREATE TABLE objective_redacted_messages (
      attempt TEXT PRIMARY KEY REFERENCES objective_messages(attempt) ON DELETE CASCADE,
      digest TEXT NOT NULL
    ) STRICT;
CREATE INDEX messages_by_contact ON objective_messages(chat_id);
CREATE INDEX requests_by_goal ON objective_messages(objective_id,request);
CREATE TABLE objective_bookings (
      attempt TEXT PRIMARY KEY, objective TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL, contact INTEGER NOT NULL, destination TEXT NOT NULL,
      booking INTEGER NOT NULL, state TEXT NOT NULL, payment TEXT, notice TEXT, reported TEXT
    ) STRICT;
CREATE INDEX bookings_by_objective ON objective_bookings(objective);
CREATE TABLE objective_page_offers (
      attempt TEXT PRIMARY KEY REFERENCES objective_bookings(attempt) ON DELETE CASCADE,
      offer TEXT NOT NULL
    ) STRICT;
CREATE TABLE objective_booking_withdrawals (
      message TEXT PRIMARY KEY REFERENCES objective_messages(attempt) ON DELETE CASCADE,
      request TEXT NOT NULL REFERENCES objective_bookings(attempt) ON DELETE CASCADE
    ) STRICT;
CREATE TABLE objective_grants (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      confirmation TEXT NOT NULL, grant_id TEXT PRIMARY KEY, UNIQUE(objective_id,confirmation)
    ) STRICT;
CREATE TABLE objective_contacts (
      grant_id TEXT NOT NULL REFERENCES objective_grants(grant_id) ON DELETE CASCADE,
      contact INTEGER NOT NULL, destination TEXT NOT NULL,
      PRIMARY KEY(grant_id, contact, destination)
    ) STRICT;
CREATE TABLE objective_calendar_entries (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      occasion TEXT NOT NULL, event_id TEXT NOT NULL,
      PRIMARY KEY (objective_id, occasion)
    ) STRICT;
CREATE TABLE objective_purchases (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      confirmation TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      claimed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(objective_id,confirmation)
    ) STRICT;
CREATE TABLE objective_purchase_attempts (
      attempt TEXT PRIMARY KEY,
      original TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      covers TEXT REFERENCES objectives(objective_id) ON DELETE SET NULL,
      state TEXT NOT NULL CHECK(state IN ('checking','failed','bought'))
    ) STRICT;
CREATE INDEX purchases_covered ON objective_purchase_attempts(covers);
CREATE TABLE objective_order_totals (
      attempt TEXT PRIMARY KEY REFERENCES objective_purchase_attempts(attempt) ON DELETE CASCADE,
      started_on TEXT NOT NULL, quantity INTEGER NOT NULL, total REAL NOT NULL,
      currency TEXT NOT NULL, submitted_at TEXT NOT NULL, reported TEXT, check_at INTEGER
    ) STRICT;
CREATE TABLE objective_phone_turns (
      event_id TEXT PRIMARY KEY REFERENCES session_events(event_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, call_id TEXT NOT NULL
    ) STRICT;
CREATE INDEX objective_phone_session ON objective_phone_turns(session_id);
CREATE INDEX objective_phone_call ON objective_phone_turns(call_id);
