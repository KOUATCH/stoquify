BEGIN;
CREATE TABLE delivery_charge_activations (
 "planId" text PRIMARY KEY REFERENCES delivery_order_charge_approvals("planId"), "organizationId" text NOT NULL,
 "salesOrderId" text NOT NULL, "actorId" text NOT NULL REFERENCES users(id), "activatedAt" timestamptz(3) NOT NULL DEFAULT now(),
 UNIQUE ("organizationId","salesOrderId"),
 FOREIGN KEY ("organizationId","salesOrderId","planId") REFERENCES delivery_order_charge_plans("organizationId","salesOrderId",id)
);
CREATE FUNCTION check_delivery_charge_activation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM id FROM sales_orders WHERE id=NEW."salesOrderId" AND "organizationId"=NEW."organizationId" AND status='DRAFT' FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT FROM delivery_order_charge_plans p JOIN delivery_order_charge_approvals a ON a."planId"=p.id
   WHERE p.id=NEW."planId" AND p."salesOrderId"=NEW."salesOrderId" AND p."organizationId"=NEW."organizationId"
     AND p."originalBasis"=delivery_charge_original_basis(p."salesOrderId"))
   OR NOT EXISTS(SELECT FROM users WHERE id=NEW."actorId" AND "organizationId"=NEW."organizationId") THEN
   RAISE EXCEPTION 'Charge activation requires the independently approved and unchanged draft' USING ERRCODE='23514';
 END IF; RETURN NEW;
END $$;
CREATE TRIGGER charge_activation_origin BEFORE INSERT ON delivery_charge_activations FOR EACH ROW EXECUTE FUNCTION check_delivery_charge_activation();
CREATE TRIGGER immutable_charge_activation BEFORE UPDATE OR DELETE ON delivery_charge_activations FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();
CREATE OR REPLACE FUNCTION hold_unposted_delivery_charges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='DRAFT' AND NEW.status NOT IN ('DRAFT','CANCELLED') AND EXISTS(SELECT FROM delivery_order_charge_approvals WHERE "salesOrderId"=OLD.id)
   AND NOT EXISTS(SELECT FROM delivery_charge_activations a JOIN delivery_order_charge_plans p ON p.id=a."planId"
     WHERE a."salesOrderId"=OLD.id AND p."organizationId"=OLD."organizationId" AND NEW.total=p."agreedTotal"
     AND NEW."shippingCost"=p.freight AND NEW."taxAmount"=(p."originalBasis"->>'merchandiseTax')::numeric+p."freightTax"
     AND NEW.subtotal=(p."originalBasis"->>'subtotal')::numeric AND NEW.discount=(p."originalBasis"->>'discount')::numeric) THEN
   RAISE EXCEPTION 'Confirm charged orders only against the original Finance-approved terms' USING ERRCODE='23514';
 END IF; RETURN NEW;
END $$;
CREATE TABLE delivery_charge_allocations (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "salesOrderId" text NOT NULL, "salesOrderLineId" text NOT NULL REFERENCES sales_order_lines(id),
 "planId" text NOT NULL REFERENCES delivery_charge_activations("planId"), "billingLineId" text UNIQUE REFERENCES delivery_billing_lines(id),
 "cancellationId" text UNIQUE REFERENCES delivery_shipment_credit_releases("cancellationId"),
 quantity numeric(12,3) NOT NULL CHECK(quantity>0), "merchandiseNet" numeric(14,2) NOT NULL CHECK("merchandiseNet">=0),
 "merchandiseTax" numeric(14,2) NOT NULL CHECK("merchandiseTax">=0), discount numeric(14,2) NOT NULL CHECK(discount>=0),
 freight numeric(14,2) NOT NULL CHECK(freight>=0), "freightTax" numeric(14,2) NOT NULL CHECK("freightTax">=0),
 CHECK(num_nonnulls("billingLineId","cancellationId")=1),
 FOREIGN KEY ("organizationId","salesOrderId","planId") REFERENCES delivery_order_charge_plans("organizationId","salesOrderId",id)
);
CREATE INDEX delivery_charge_allocation_line_idx ON delivery_charge_allocations("organizationId","salesOrderId","salesOrderLineId");
CREATE FUNCTION delivery_charge_piece(amount numeric, prior numeric, delta numeric, whole numeric) RETURNS numeric
 LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT round(amount*(prior+delta)/whole,2)-round(amount*prior/whole,2) $$;
CREATE FUNCTION check_delivery_charge_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE basis jsonb; charge jsonb; prev numeric; whole numeric;
BEGIN
 PERFORM id FROM sales_orders WHERE id=NEW."salesOrderId" AND "organizationId"=NEW."organizationId" FOR UPDATE;
 SELECT v,c INTO basis,charge FROM delivery_order_charge_plans p CROSS JOIN LATERAL jsonb_array_elements(p."originalBasis"->'lines') v
   CROSS JOIN LATERAL jsonb_array_elements(p.charges) c WHERE p.id=NEW."planId" AND p."organizationId"=NEW."organizationId" AND p."salesOrderId"=NEW."salesOrderId"
   AND v->>'salesOrderLineId'=NEW."salesOrderLineId" AND c->>'salesOrderLineId'=NEW."salesOrderLineId";
 SELECT coalesce(sum(quantity),0) INTO prev FROM delivery_charge_allocations WHERE "planId"=NEW."planId" AND "salesOrderLineId"=NEW."salesOrderLineId";
 whole=(basis->>'quantity')::numeric;
 IF whole IS NULL OR prev+NEW.quantity>whole OR
   (NEW."merchandiseNet",NEW."merchandiseTax",NEW.discount,NEW.freight,NEW."freightTax") IS DISTINCT FROM
   (delivery_charge_piece((basis->>'merchandiseNet')::numeric,prev,NEW.quantity,whole),delivery_charge_piece((basis->>'merchandiseTax')::numeric,prev,NEW.quantity,whole),
    delivery_charge_piece((basis->>'discount')::numeric,prev,NEW.quantity,whole),delivery_charge_piece((charge->>'freight')::numeric,prev,NEW.quantity,whole),
    delivery_charge_piece((charge->>'freightTax')::numeric,prev,NEW.quantity,whole)) THEN
   RAISE EXCEPTION 'Allocated delivery amounts must conserve each original component' USING ERRCODE='23514'; END IF;
 IF NEW."billingLineId" IS NOT NULL AND NOT EXISTS(SELECT FROM delivery_billing_lines l JOIN delivery_billing_outcomes b ON b.id=l."billingOutcomeId"
   AND b."organizationId"=l."organizationId" WHERE l.id=NEW."billingLineId" AND l."salesOrderLineId"=NEW."salesOrderLineId" AND b."salesOrderId"=NEW."salesOrderId"
   AND b."organizationId"=NEW."organizationId" AND b."invoiceSourceKey" LIKE 'delivery-proof:%' AND l."billedQuantity"=NEW.quantity
   AND l."discountAmount"=NEW.discount AND l."taxAmount"=NEW."merchandiseTax"+NEW."freightTax"
   AND l."lineTotal"=NEW."merchandiseNet"+NEW."merchandiseTax"+NEW.freight+NEW."freightTax") THEN
   RAISE EXCEPTION 'Charge allocation requires the exact original invoice line' USING ERRCODE='23514'; END IF;
 IF NEW."cancellationId" IS NOT NULL AND NOT EXISTS(SELECT FROM delivery_shipment_credit_releases c WHERE c."cancellationId"=NEW."cancellationId"
   AND c."organizationId"=NEW."organizationId" AND c."salesOrderId"=NEW."salesOrderId" AND c."salesOrderLineId"=NEW."salesOrderLineId"
   AND c.quantity=NEW.quantity AND c.net=NEW."merchandiseNet"+NEW.freight AND c.tax=NEW."merchandiseTax"+NEW."freightTax" AND c.discount=NEW.discount) THEN
   RAISE EXCEPTION 'Charge cancellation requires the exact native backorder credit release' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER charge_slice BEFORE INSERT ON delivery_charge_allocations FOR EACH ROW EXECUTE FUNCTION check_delivery_charge_allocation();
CREATE TRIGGER immutable_charge_slice BEFORE UPDATE OR DELETE ON delivery_charge_allocations FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();
CREATE FUNCTION finish_charged_delivery_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM delivery_charge_activations WHERE "organizationId"=NEW."organizationId" AND "salesOrderId"=NEW."salesOrderId") THEN RETURN NULL; END IF;
 IF TG_TABLE_NAME='delivery_billing_outcomes' THEN
   IF NEW."invoiceSourceKey" NOT LIKE 'delivery-proof:%' OR NEW."invoiceSourceKey" IS NULL OR EXISTS(SELECT FROM delivery_billing_lines l WHERE l."billingOutcomeId"=NEW.id
      AND NOT EXISTS(SELECT FROM delivery_charge_allocations a WHERE a."billingLineId"=l.id))
    OR NOT (SELECT coalesce(sum(a."merchandiseNet"+a.discount),0)=NEW.subtotal AND coalesce(sum(a.discount),0)=NEW."discountAmount"
       AND coalesce(sum(a."merchandiseTax"+a."freightTax"),0)=NEW."taxAmount" AND
       coalesce(sum(a."merchandiseNet"+a."merchandiseTax"+a.freight+a."freightTax"),0)=NEW."totalAmount"
       FROM delivery_charge_allocations a JOIN delivery_billing_lines l ON l.id=a."billingLineId" WHERE l."billingOutcomeId"=NEW.id) THEN
     RAISE EXCEPTION 'Charged invoices require every native line and the exact approved total' USING ERRCODE='23514'; END IF;
 ELSIF NOT EXISTS(SELECT FROM delivery_charge_allocations WHERE "cancellationId"=NEW."cancellationId") THEN
   RAISE EXCEPTION 'Charged backorders require an explicit charge release' USING ERRCODE='23514';
 END IF; RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER charged_delivery_document AFTER INSERT OR UPDATE ON delivery_billing_outcomes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finish_charged_delivery_source();
CREATE CONSTRAINT TRIGGER charged_delivery_cancel AFTER INSERT ON delivery_shipment_credit_releases DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finish_charged_delivery_source();
COMMIT;
