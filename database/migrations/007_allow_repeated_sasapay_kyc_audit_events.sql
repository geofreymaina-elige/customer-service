DO $$
DECLARE
    unique_constraint RECORD;
    unique_index RECORD;
BEGIN
    FOR unique_constraint IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.sasapay_kyc_submission_log'::regclass
          AND contype = 'u'
    LOOP
        EXECUTE format(
            'ALTER TABLE public.sasapay_kyc_submission_log DROP CONSTRAINT %I',
            unique_constraint.conname
        );
    END LOOP;

    FOR unique_index IN
        SELECT index_namespace.nspname AS schema_name, index_class.relname AS index_name
        FROM pg_index AS indexes
        JOIN pg_class AS index_class ON index_class.oid = indexes.indexrelid
        JOIN pg_namespace AS index_namespace ON index_namespace.oid = index_class.relnamespace
        WHERE indexes.indrelid = 'public.sasapay_kyc_submission_log'::regclass
          AND indexes.indisunique
          AND NOT indexes.indisprimary
          AND index_namespace.nspname = 'public'
          AND NOT EXISTS (
              SELECT 1
              FROM pg_constraint AS constraints
              WHERE constraints.conindid = indexes.indexrelid
          )
    LOOP
        EXECUTE format(
            'DROP INDEX IF EXISTS %I.%I',
            unique_index.schema_name,
            unique_index.index_name
        );
    END LOOP;
END $$;
