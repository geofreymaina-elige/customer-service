CREATE OR REPLACE VIEW public.sasapay_submitted_onboarding_applications_v AS
WITH onboarding_jobs AS (
    SELECT
        j.id,
        j.uuid,
        j.job_type,
        j.status,
        j.attempts,
        j.created_at,
        CASE
            WHEN j.payload->>'customerId' ~ '^[0-9]+$'
            THEN (j.payload->>'customerId')::BIGINT
        END AS customer_id,
        CASE
            WHEN j.payload->>'applicationId' ~ '^[0-9]+$'
            THEN (j.payload->>'applicationId')::BIGINT
        END AS application_id,
        j.payload->>'submissionId' AS submission_id
    FROM jobs AS j
    WHERE j.job_type IN (
        'sasapay_waas_onboarding',
        'sasapay_otp_confirmation',
        'sasapay_waas_kyc_upload',
        'sasapay_kyc_submission_upload',
        'KycVerificationJob'
    )
)
SELECT
    c.id AS customer_id,
    c.uuid AS customer_uuid,
    c.astpp_id,
    c.first_name,
    c.last_name,
    c.phone_number,

    ca.id AS customer_application_id,
    ca.application_id AS astpp_application_id,
    ca.kyc_status,
    ca.sasapay_account_number,
    ca.sasapay_account_status,

    cad.id AS applicant_detail_id,
    cad.uuid AS applicant_detail_uuid,
    cad.application_type,
    cad.identity_document_type AS document_type,
    cad.sasapay_submission_status AS detail_submission_status,
    COALESCE(cad.sasapay_request_id, ca.sasapay_request_id) AS sasapay_request_id,
    COALESCE(cad.sasapay_submitted_at, ca.submitted_at, cad.created_at) AS submitted_at,

    latest_job.id AS latest_job_id,
    latest_job.uuid AS latest_job_uuid,
    latest_job.job_type AS latest_job_type,
    latest_job.status AS latest_job_status,
    latest_job.attempts AS latest_job_attempts,
    latest_job.created_at AS latest_job_created_at,
    latest_job.association_scope
FROM customers AS c
LEFT JOIN customer_applications AS ca
    ON ca.customer_id = c.id
LEFT JOIN customer_applicant_details AS cad
    ON cad.customer_application_id = ca.id
LEFT JOIN LATERAL (
    SELECT
        oj.id,
        oj.uuid,
        oj.job_type,
        oj.status,
        oj.attempts,
        oj.created_at,
        CASE
            WHEN cad.id IS NOT NULL AND oj.submission_id = cad.id::TEXT THEN 'submission'
            WHEN ca.id IS NOT NULL AND oj.application_id = ca.id THEN 'application'
            ELSE 'customer'
        END AS association_scope
    FROM onboarding_jobs AS oj
    WHERE oj.customer_id = c.id
    ORDER BY oj.created_at DESC, oj.id DESC
    LIMIT 1
) AS latest_job ON TRUE
WHERE EXISTS (
    SELECT 1
    FROM onboarding_jobs AS oj
    WHERE oj.customer_id = c.id
)
AND (
    ca.submitted_at IS NOT NULL
    OR ca.sasapay_request_id IS NOT NULL
    OR cad.sasapay_submitted_at IS NOT NULL
    OR cad.sasapay_request_id IS NOT NULL
    OR cad.sasapay_submission_status IN (
        'submitted_for_review',
        'approved_for_psp',
        'awaiting_psp_result',
        'processing_psp_upload',
        'psp_upload_failed',
        'psp_approved',
        'psp_rejected'
    )
);
