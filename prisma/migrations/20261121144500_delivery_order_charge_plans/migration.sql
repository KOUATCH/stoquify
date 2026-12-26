BEGIN;

CREATE TABLE delivery_order_charge_plans (
  id text PRIMARY KEY,
  "organizationId" text NOT NULL REFERENCES organizations(id),
  "salesOrderId" text NOT NULL REFERENCES sales_orders(id),
  "locationId" text NOT NULL REFERENCES locations(id),
  "preparedById" text NOT NULL REFERENCES users(id),
  "commandId" text NOT NULL,
  "commandHash" varchar(64) NOT NULL CHECK ("commandHash" ~ '^[0-9a-f]{64}$'),
  currency varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reference text NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 191),
  "originalBasis" jsonb NOT NULL,
  charges jsonb NOT NULL CHECK (jsonb_typeof(charges)='array' AND jsonb_array_length(charges) BETWEEN 1 AND 500),
  freight numeric(14,2) NOT NULL CHECK (freight>0),
  "freightTax" numeric(14,2) NOT NULL CHECK ("freightTax">=0),
  "agreedTotal" numeric(14,2) NOT NULL CHECK ("agreedTotal">=0),
  "preparedAt" timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE ("organizationId","commandId"), UNIQUE ("organizationId","salesOrderId",id)
);
CREATE TABLE delivery_order_charge_approvals (
  "planId" text PRIMARY KEY,
  "organizationId" text NOT NULL,
  "salesOrderId" text NOT NULL,
  "approvedById" text NOT NULL REFERENCES users(id),
  "commandId" text NOT NULL,
  "approvedAt" timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE ("organizationId","commandId"), UNIQUE ("organizationId","salesOrderId"),
  FOREIGN KEY ("organizationId","salesOrderId","planId") REFERENCES delivery_order_charge_plans("organizationId","salesOrderId",id)
);

CREATE FUNCTION delivery_charge_original_basis(order_id text) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object('version', o.version,'pricingHash',o."priceTaxSnapshotHash",'customerId',o."customerId",
   'locationId',o."locationId",'subtotal',o.subtotal::text,'discount',o.discount::text,'merchandiseTax',o."taxAmount"::text,
   'originalFreight',o."shippingCost"::text,'total',o.total::text,'currency',g.currency,
   'lines',(SELECT jsonb_agg(jsonb_build_object('salesOrderLineId',l.id,'itemId',l."itemId",
      'quantity',l.quantity::text,'unitPrice',l."unitPrice"::text,'discount',l.discount::text,
      'merchandiseNet',(l."lineTotal"-l."taxAmount")::text,'merchandiseTax',l."taxAmount"::text,
      'taxRate',l."taxRate"::text) ORDER BY l.id) FROM sales_order_lines l WHERE l."salesOrderId"=o.id))
 FROM sales_orders o JOIN organizations g ON g.id=o."organizationId" WHERE o.id=order_id
$$;

CREATE FUNCTION check_delivery_charge_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o sales_orders%ROWTYPE; c jsonb; line_count integer;
BEGIN
 SELECT * INTO o FROM sales_orders WHERE id=NEW."salesOrderId" AND "organizationId"=NEW."organizationId"
  AND "locationId"=NEW."locationId" FOR UPDATE;
 IF o.id IS NULL OR o.channel<>'DELIVERY' OR o.status<>'DRAFT' OR o."deletedAt" IS NOT NULL
   OR o."shippingCost"<>0 OR o."priceTaxSnapshotHash" IS NULL OR o."priceTaxSnapshotHash"!~'^[a-f0-9]{64}$'
   OR NOT EXISTS(SELECT FROM users WHERE id=NEW."preparedById" AND "organizationId"=NEW."organizationId")
   OR EXISTS(SELECT FROM delivery_order_charge_approvals WHERE "salesOrderId"=o.id) THEN
   RAISE EXCEPTION 'Charge plan requires an unapproved native draft with known original terms' USING ERRCODE='23514';
 END IF;
 PERFORM id FROM sales_order_lines WHERE "salesOrderId"=o.id ORDER BY id FOR SHARE;
 NEW."originalBasis" := delivery_charge_original_basis(o.id);
 IF (NEW."originalBasis"->>'currency') IS DISTINCT FROM NEW.currency OR
   o.total<>o.subtotal-o.discount+o."taxAmount" OR
   NOT (SELECT count(*)>0 AND sum("lineTotal")=o.total AND sum("taxAmount")=o."taxAmount" AND sum(discount)=o.discount
          FROM sales_order_lines WHERE "salesOrderId"=o.id) THEN
   RAISE EXCEPTION 'Original merchandise, discount, tax, total and currency must reconcile' USING ERRCODE='23514';
 END IF;
 SELECT count(*) INTO line_count FROM sales_order_lines WHERE "salesOrderId"=o.id;
 IF line_count<>jsonb_array_length(NEW.charges) OR
    line_count<>(SELECT count(DISTINCT x->>'salesOrderLineId') FROM jsonb_array_elements(NEW.charges) x) THEN
   RAISE EXCEPTION 'Provide exactly one explicit charge for every order line' USING ERRCODE='23514';
 END IF;
 FOR c IN SELECT value FROM jsonb_array_elements(NEW.charges) LOOP
   IF NOT EXISTS(SELECT FROM sales_order_lines WHERE id=c->>'salesOrderLineId' AND "salesOrderId"=o.id)
     OR coalesce(c->>'freight','') !~ '^[0-9]{1,12}\.[0-9]{2}$'
     OR coalesce(c->>'freightTax','') !~ '^[0-9]{1,12}\.[0-9]{2}$'
     OR ((c->>'freight')::numeric=0 AND (c->>'freightTax')::numeric<>0)
     OR ((c->>'freight')::numeric>0 AND length(btrim(coalesce(c->>'taxReference',''))) NOT BETWEEN 1 AND 191) THEN
     RAISE EXCEPTION 'Invalid line charge or absent freight tax evidence' USING ERRCODE='23514';
   END IF;
 END LOOP;
 IF (SELECT sum((x->>'freight')::numeric)<>NEW.freight OR sum((x->>'freightTax')::numeric)<>NEW."freightTax" FROM jsonb_array_elements(NEW.charges) x)
    OR NEW."agreedTotal"<>o.total+NEW.freight+NEW."freightTax" THEN
   RAISE EXCEPTION 'Agreed customer total must reconcile to original terms and explicit charges' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER retain_terms BEFORE INSERT ON delivery_order_charge_plans FOR EACH ROW EXECUTE FUNCTION check_delivery_charge_plan();

CREATE FUNCTION check_delivery_charge_approval() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p delivery_order_charge_plans%ROWTYPE; o sales_orders%ROWTYPE;
BEGIN
 SELECT * INTO p FROM delivery_order_charge_plans WHERE id=NEW."planId" AND "organizationId"=NEW."organizationId" AND "salesOrderId"=NEW."salesOrderId";
 SELECT * INTO o FROM sales_orders WHERE id=NEW."salesOrderId" AND "organizationId"=NEW."organizationId" FOR UPDATE;
 PERFORM id FROM sales_order_lines WHERE "salesOrderId"=o.id ORDER BY id FOR SHARE;
 IF p.id IS NULL OR o.id IS NULL OR o.status<>'DRAFT' OR o."deletedAt" IS NOT NULL
   OR NEW."approvedById"=p."preparedById" OR NOT EXISTS(SELECT FROM users WHERE id=NEW."approvedById" AND "organizationId"=NEW."organizationId")
   OR p."originalBasis" IS DISTINCT FROM delivery_charge_original_basis(o.id) THEN
   RAISE EXCEPTION 'Charge approval requires independent review of the unchanged draft' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER independent_approval BEFORE INSERT ON delivery_order_charge_approvals FOR EACH ROW EXECUTE FUNCTION check_delivery_charge_approval();
CREATE FUNCTION immutable_delivery_charge_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Charge plan evidence is immutable' USING ERRCODE='23514'; END $$;
CREATE TRIGGER immutable_terms BEFORE UPDATE OR DELETE ON delivery_order_charge_plans FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();
CREATE TRIGGER immutable_approval BEFORE UPDATE OR DELETE ON delivery_order_charge_approvals FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();

-- Approved pilot charges cannot leave the draft through an older zero-freight release.
CREATE FUNCTION hold_unposted_delivery_charges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='DRAFT' AND NEW.status NOT IN ('DRAFT','CANCELLED')
   AND EXISTS(SELECT FROM delivery_order_charge_approvals a WHERE a."organizationId"=OLD."organizationId" AND a."salesOrderId"=OLD.id) THEN
   RAISE EXCEPTION 'Approved freight is held for Finance until the charged billing workflow is available' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER hold_unposted_charges BEFORE UPDATE OF status ON sales_orders FOR EACH ROW EXECUTE FUNCTION hold_unposted_delivery_charges();
COMMIT;
