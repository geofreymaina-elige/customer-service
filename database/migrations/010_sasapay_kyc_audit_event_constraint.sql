-- Do not restrict SasaPay KYC audit event names; new callback and worker
-- event types must not break historical or in-flight submissions.
ALTER TABLE public.sasapay_kyc_submission_log
    DROP CONSTRAINT IF EXISTS ck_sasapay_log_event_type;
