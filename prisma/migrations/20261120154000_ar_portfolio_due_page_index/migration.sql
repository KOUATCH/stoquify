-- Global portfolio pages seek in due-date and document-id order across customers.
CREATE INDEX CONCURRENTLY "customer_receivable_documents_org_due_id_idx"
  ON "customer_receivable_documents" ("organizationId", "dueDate", "id");
