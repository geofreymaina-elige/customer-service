CREATE TABLE IF NOT EXISTS sasapay_kyc_callback_receipts (
    id BIGSERIAL PRIMARY KEY,
    customer_application_id BIGINT REFERENCES customer_applications(id) ON DELETE SET NULL,
    account_number VARCHAR(64) NOT NULL,
    account_status VARCHAR(32),
    payment_reference VARCHAR(128),
    transaction_code VARCHAR(128),
    callback_payload JSONB NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sasapay_callback_receipts_account
    ON sasapay_kyc_callback_receipts(account_number, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_sasapay_callback_receipts_reference
    ON sasapay_kyc_callback_receipts(payment_reference)
    WHERE payment_reference IS NOT NULL;
