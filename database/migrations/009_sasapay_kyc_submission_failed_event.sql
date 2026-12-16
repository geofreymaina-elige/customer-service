ALTER TABLE public.sasapay_kyc_submission_log
    DROP CONSTRAINT IF EXISTS ck_sasapay_log_event_type;

ALTER TABLE public.sasapay_kyc_submission_log
    ADD CONSTRAINT ck_sasapay_log_event_type CHECK (
        event_type IN (
            'submission_created', 'documents_uploaded', 'documents_updated',
            'submitted_for_review', 'submission_failed', 'admin_approved',
            'admin_rejected', 'queued_for_psp', 'psp_upload_started',
            'psp_upload_succeeded', 'psp_upload_failed',
            'psp_callback_received', 'psp_approved', 'psp_rejected'
        )
    );
