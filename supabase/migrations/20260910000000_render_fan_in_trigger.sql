-- P4.4 Event-Driven Render Fan-In Migration
-- Adds expected_render_jobs column and check_and_finalize_render_fan_in stored procedure

ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS expected_render_jobs integer DEFAULT 0;

-- Update state machine transition check to allow waiting_render, ready_for_delivery_validation, and finalizing
CREATE OR REPLACE FUNCTION public.check_job_state_transition()
RETURNS trigger AS $$
BEGIN
  -- If status hasn't changed, allow the update
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  -- Allow transition to failed or cancelled from anywhere
  IF NEW.status IN ('failed', 'cancelled') THEN
    RETURN NEW;
  END IF;

  -- Validate specific transitions
  IF OLD.status = 'queued' AND NEW.status = 'processing' THEN
    RETURN NEW;
  ELSIF OLD.status = 'processing' AND NEW.status IN ('transcribing', 'detecting_clips', 'recovering', 'rendering', 'waiting_render') THEN
    RETURN NEW;
  ELSIF OLD.status = 'transcribing' AND NEW.status IN ('detecting_clips', 'recovering') THEN
    RETURN NEW;
  ELSIF OLD.status = 'detecting_clips' AND NEW.status IN ('ranking', 'rendering', 'waiting_render', 'recovering') THEN
    RETURN NEW;
  ELSIF OLD.status = 'recovering' AND NEW.status IN ('ranking', 'rendering', 'waiting_render', 'detecting_clips') THEN
    RETURN NEW;
  ELSIF OLD.status = 'ranking' AND NEW.status IN ('rendering', 'waiting_render') THEN
    RETURN NEW;
  ELSIF OLD.status IN ('rendering', 'waiting_render') AND NEW.status IN ('waiting_render', 'ready_for_delivery_validation', 'uploading', 'completed') THEN
    RETURN NEW;
  ELSIF OLD.status = 'ready_for_delivery_validation' AND NEW.status IN ('finalizing', 'completed', 'failed') THEN
    RETURN NEW;
  ELSIF OLD.status = 'finalizing' AND NEW.status IN ('completed', 'failed') THEN
    RETURN NEW;
  ELSIF OLD.status = 'uploading' AND NEW.status = 'completed' THEN
    RETURN NEW;
  ELSIF OLD.status IN ('processing', 'detecting_clips', 'transcribing', 'recovering') AND NEW.status = 'queued' THEN
    RETURN NEW;
  END IF;

  -- If we get here, the transition is invalid
  RAISE EXCEPTION 'Invalid job state transition from % to %', OLD.status, NEW.status;
END;
$$ LANGUAGE plpgsql;

-- Stored procedure for atomic render fan-in check and state transition
CREATE OR REPLACE FUNCTION public.check_and_finalize_render_fan_in(p_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_expected int;
  v_terminal_count int;
  v_parent_status text;
BEGIN
  -- Lock parent job row for update to guarantee atomic race condition resolution
  SELECT expected_render_jobs, status INTO v_expected, v_parent_status
  FROM public.jobs
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'job_not_found', 'claimed', false);
  END IF;

  -- Count terminal render jobs
  SELECT count(*) INTO v_terminal_count
  FROM public.render_jobs
  WHERE job_id = p_job_id
    AND status IN ('completed', 'failed', 'dead_letter');

  -- If all expected jobs have terminated and parent is waiting
  IF v_expected > 0 AND v_terminal_count >= v_expected THEN
    IF v_parent_status IN ('rendering', 'waiting_render') THEN
      UPDATE public.jobs
      SET status = 'ready_for_delivery_validation',
          updated_at = now()
      WHERE id = p_job_id;

      RETURN jsonb_build_object(
        'status', 'ready_for_delivery_validation',
        'claimed', true,
        'terminal_count', v_terminal_count,
        'expected_jobs', v_expected
      );
    ELSE
      RETURN jsonb_build_object(
        'status', v_parent_status,
        'claimed', false,
        'terminal_count', v_terminal_count,
        'expected_jobs', v_expected
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'status', 'in_progress',
    'claimed', false,
    'terminal_count', v_terminal_count,
    'expected_jobs', v_expected
  );
END;
$$;
