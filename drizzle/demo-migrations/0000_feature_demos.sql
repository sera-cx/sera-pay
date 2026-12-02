CREATE SCHEMA IF NOT EXISTS "sera_demo";
--> statement-breakpoint
CREATE TYPE "sera_demo"."api_config_mode" AS ENUM('mock', 'test', 'live');--> statement-breakpoint
CREATE TYPE "sera_demo"."compliance_check_type" AS ENUM('merchant_wallet', 'sub_wallet', 'payer_wallet', 'recipient_wallet');--> statement-breakpoint
CREATE TYPE "sera_demo"."compliance_status" AS ENUM('clear', 'blocked', 'unavailable', 'skipped');--> statement-breakpoint
CREATE TYPE "sera_demo"."payment_intent_status" AS ENUM('created', 'open', 'processing', 'paid', 'expired', 'canceled', 'failed');--> statement-breakpoint
CREATE TYPE "sera_demo"."sera_auth_mode" AS ENUM('none', 'api_key', 'eip712');--> statement-breakpoint
CREATE TYPE "sera_demo"."sub_wallet_status" AS ENUM('active', 'archived');--> statement-breakpoint
CREATE TYPE "sera_demo"."transaction_status" AS ENUM('pending', 'confirming', 'confirmed', 'failed', 'canceled');--> statement-breakpoint
CREATE TYPE "sera_demo"."user_role" AS ENUM('user', 'admin');--> statement-breakpoint
CREATE TABLE "sera_demo"."api_key_configs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"seraApiBaseUrl" varchar(255) DEFAULT 'https://api.sera.cx/api/v1' NOT NULL,
	"seraApiKeyEncrypted" text,
	"merchantKeyTestEncrypted" text,
	"merchantKeyLiveEncrypted" text,
	"seraApiKeyLast4" varchar(12),
	"seraWebhookSecretEncrypted" text,
	"seraWebhookSecretLast4" varchar(12),
	"mode" "sera_demo"."api_config_mode" DEFAULT 'live' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_key_configs_merchantId_unique" UNIQUE("merchantId")
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."compliance_screening_logs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36),
	"address" varchar(80) NOT NULL,
	"provider" varchar(40) NOT NULL,
	"checkType" "sera_demo"."compliance_check_type" NOT NULL,
	"status" "sera_demo"."compliance_status" NOT NULL,
	"responseStatus" integer,
	"responseBody" text,
	"errorMessage" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."menu_items" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"menuId" varchar(36) NOT NULL,
	"name" varchar(120) NOT NULL,
	"description" varchar(500),
	"itemCode" varchar(64),
	"price" numeric(20, 6) NOT NULL,
	"coin" varchar(20) DEFAULT 'USDC' NOT NULL,
	"imageUrl" varchar(512),
	"category" varchar(60),
	"sortOrder" integer DEFAULT 0 NOT NULL,
	"isActive" integer DEFAULT 1 NOT NULL,
	"soldOutUntil" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."menu_orders" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"menuId" varchar(36) NOT NULL,
	"paymentId" varchar(36),
	"paymentIntentId" varchar(36),
	"transactionId" varchar(36),
	"status" varchar(24) DEFAULT 'created' NOT NULL,
	"pax" integer DEFAULT 1 NOT NULL,
	"businessCategory" varchar(80),
	"category_1" text,
	"category_2" text,
	"category_3" text,
	"category_4" text,
	"category_5" text,
	"category_6" text,
	"items" text NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"coin" varchar(20) NOT NULL,
	"customerName" varchar(120),
	"orderedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."menus" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"name" varchar(120) NOT NULL,
	"description" varchar(500),
	"businessCategory" varchar(80),
	"businessCategoryOther" varchar(120),
	"slug" varchar(80) NOT NULL,
	"isActive" integer DEFAULT 1 NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "menus_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."merchant_qr_requests" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"chainId" integer NOT NULL,
	"receiverAddress" varchar(42) NOT NULL,
	"checkoutUrl" text NOT NULL,
	"terms" jsonb NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."merchants" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"walletAddress" varchar(42) NOT NULL,
	"name" varchar(120) NOT NULL,
	"nameIsCustom" boolean DEFAULT false NOT NULL,
	"description" varchar(500),
	"apiKey" varchar(80) NOT NULL,
	"receiveCoin" varchar(20) DEFAULT 'USDC',
	"logoData" text,
	"webhookUrl" varchar(512),
	"webhookSecret" varchar(64),
	"storeAddress" varchar(42),
	"qrFgColor" varchar(9),
	"qrBgColor" varchar(9),
	"qrStyle" varchar(20),
	"qrMode" varchar(20) DEFAULT 'standard',
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "merchants_walletAddress_unique" UNIQUE("walletAddress"),
	CONSTRAINT "merchants_apiKey_unique" UNIQUE("apiKey")
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."payment_intents" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"subWalletId" varchar(36),
	"amount" numeric(36, 18) NOT NULL,
	"coin" varchar(20) NOT NULL,
	"receiverAddress" varchar(42) NOT NULL,
	"chainId" integer DEFAULT 1 NOT NULL,
	"customerEmail" varchar(320),
	"customerName" varchar(120),
	"description" varchar(500),
	"metadata" text,
	"checkoutUrl" text NOT NULL,
	"status" "sera_demo"."payment_intent_status" DEFAULT 'created' NOT NULL,
	"transactionId" varchar(36),
	"expiresAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."sera_api_request_logs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36),
	"seraApiBaseUrl" varchar(255) NOT NULL,
	"endpoint" varchar(160) NOT NULL,
	"method" varchar(10) NOT NULL,
	"authMode" "sera_demo"."sera_auth_mode" DEFAULT 'none' NOT NULL,
	"requestQuery" text,
	"requestBody" text,
	"responseStatus" integer,
	"responseBody" text,
	"errorMessage" text,
	"durationMs" integer NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."sub_wallets" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"label" varchar(120) NOT NULL,
	"address" varchar(42) NOT NULL,
	"chainId" integer DEFAULT 1 NOT NULL,
	"receiveCoin" varchar(20) DEFAULT 'USDC',
	"status" "sera_demo"."sub_wallet_status" DEFAULT 'active' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."transaction_hash_ownership" (
	"txHash" varchar(66) PRIMARY KEY NOT NULL,
	"ownerKind" varchar(16) NOT NULL,
	"directTransactionId" varchar(36),
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "transaction_hash_ownership_directTransactionId_unique" UNIQUE("directTransactionId"),
	CONSTRAINT "ck_transaction_hash_ownership_hash" CHECK ("sera_demo"."transaction_hash_ownership"."txHash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "ck_transaction_hash_ownership_kind" CHECK (("sera_demo"."transaction_hash_ownership"."ownerKind" = 'direct' AND "sera_demo"."transaction_hash_ownership"."directTransactionId" IS NOT NULL)
        OR ("sera_demo"."transaction_hash_ownership"."ownerKind" = 'sera' AND "sera_demo"."transaction_hash_ownership"."directTransactionId" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."transactions" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"qrRequestId" varchar(36),
	"txHash" varchar(66),
	"fromAddress" varchar(42),
	"toAddress" varchar(42) NOT NULL,
	"coin" varchar(20) NOT NULL,
	"amount" numeric(36, 18) NOT NULL,
	"amountUsd" numeric(20, 6),
	"chainId" integer DEFAULT 1 NOT NULL,
	"status" "sera_demo"."transaction_status" DEFAULT 'pending' NOT NULL,
	"payCoin" varchar(20),
	"payAmount" numeric(36, 18),
	"memo" varchar(200),
	"notes" text,
	"checkoutAttemptKey" varchar(66),
	"quoteUuid" varchar(128),
	"routeUuid" numeric(78, 0),
	"intentHash" varchar(66),
	"tradeId" varchar(128),
	"seraAddress" varchar(42),
	"seraVaultAddress" varchar(42),
	"seraSorAddress" varchar(42),
	"payTokenAddress" varchar(42),
	"receiveTokenAddress" varchar(42),
	"payTokenDecimals" integer,
	"receiveTokenDecimals" integer,
	"requestedPayAmountRaw" numeric(78, 0),
	"maximumPayAmountRaw" numeric(78, 0),
	"targetReceiveAmountRaw" numeric(78, 0),
	"minimumReceiveAmountRaw" numeric(78, 0),
	"initialDepositAmountRaw" numeric(78, 0),
	"quoteExpiresAt" timestamp with time zone,
	"intentDeadline" timestamp with time zone,
	"permitRequired" integer,
	"permitDeadline" timestamp with time zone,
	"submitState" varchar(32),
	"submittedBlockNumber" numeric(78, 0),
	"seraStatus" varchar(64),
	"intentMatchedAt" timestamp with time zone,
	"intentMatchedTxHash" varchar(66),
	"intentMatchedBlockNumber" numeric(78, 0),
	"provisionalSettlementAt" timestamp with time zone,
	"provisionalSettlementTxHash" varchar(66),
	"provisionalSettlementBlockNumber" numeric(78, 0),
	"provisionalSettlementBlockHash" varchar(66),
	"provisionalSettlementConfirmations" integer,
	"seraOutcomeSyncedAt" timestamp with time zone,
	"actualPayAmountRaw" numeric(78, 0),
	"actualReceiveAmountRaw" numeric(78, 0),
	"feeAmountRaw" numeric(78, 0),
	"feeTokenAddress" varchar(42),
	"settlementTxHash" varchar(66),
	"failureCode" varchar(128),
	"verified" integer DEFAULT 0 NOT NULL,
	"notifiedAt" timestamp with time zone,
	"webhookSentAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_transactions_provisional_settlement_complete" CHECK ((
        ("sera_demo"."transactions"."provisionalSettlementAt" IS NULL
          AND "sera_demo"."transactions"."provisionalSettlementTxHash" IS NULL
          AND "sera_demo"."transactions"."provisionalSettlementBlockNumber" IS NULL
          AND "sera_demo"."transactions"."provisionalSettlementBlockHash" IS NULL
          AND "sera_demo"."transactions"."provisionalSettlementConfirmations" IS NULL)
        OR
        ("sera_demo"."transactions"."provisionalSettlementAt" IS NOT NULL
          AND "sera_demo"."transactions"."provisionalSettlementTxHash" IS NOT NULL
          AND "sera_demo"."transactions"."provisionalSettlementBlockNumber" IS NOT NULL
          AND "sera_demo"."transactions"."provisionalSettlementBlockHash" IS NOT NULL
          AND "sera_demo"."transactions"."provisionalSettlementConfirmations" BETWEEN 1 AND 2)
      ))
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."users" (
	"id" serial PRIMARY KEY NOT NULL,
	"openId" varchar(64) NOT NULL,
	"name" text,
	"email" varchar(320),
	"loginMethod" varchar(64),
	"privy_wallet" varchar(42),
	"user_wallet" varchar(42),
	"wallet_type" varchar(32),
	"role" "sera_demo"."user_role" DEFAULT 'user' NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"lastSignedIn" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_openId_unique" UNIQUE("openId")
);
--> statement-breakpoint
CREATE TABLE "sera_demo"."webhook_logs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"merchantId" varchar(36) NOT NULL,
	"txId" varchar(36) NOT NULL,
	"txHash" varchar(66),
	"url" varchar(512) NOT NULL,
	"statusCode" integer,
	"success" integer DEFAULT 0 NOT NULL,
	"responseBody" text,
	"error" text,
	"sentAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sera_demo"."api_key_configs" ADD CONSTRAINT "api_key_configs_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."compliance_screening_logs" ADD CONSTRAINT "compliance_screening_logs_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."menu_items" ADD CONSTRAINT "menu_items_menuId_menus_id_fk" FOREIGN KEY ("menuId") REFERENCES "sera_demo"."menus"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."menu_orders" ADD CONSTRAINT "menu_orders_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."menu_orders" ADD CONSTRAINT "menu_orders_menuId_menus_id_fk" FOREIGN KEY ("menuId") REFERENCES "sera_demo"."menus"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."menu_orders" ADD CONSTRAINT "menu_orders_transactionId_transactions_id_fk" FOREIGN KEY ("transactionId") REFERENCES "sera_demo"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."menus" ADD CONSTRAINT "menus_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."merchant_qr_requests" ADD CONSTRAINT "merchant_qr_requests_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."payment_intents" ADD CONSTRAINT "payment_intents_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."payment_intents" ADD CONSTRAINT "payment_intents_subWalletId_sub_wallets_id_fk" FOREIGN KEY ("subWalletId") REFERENCES "sera_demo"."sub_wallets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."payment_intents" ADD CONSTRAINT "payment_intents_transactionId_transactions_id_fk" FOREIGN KEY ("transactionId") REFERENCES "sera_demo"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."sera_api_request_logs" ADD CONSTRAINT "sera_api_request_logs_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."sub_wallets" ADD CONSTRAINT "sub_wallets_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."transactions" ADD CONSTRAINT "transactions_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."transactions" ADD CONSTRAINT "transactions_qrRequestId_merchant_qr_requests_id_fk" FOREIGN KEY ("qrRequestId") REFERENCES "sera_demo"."merchant_qr_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."webhook_logs" ADD CONSTRAINT "webhook_logs_merchantId_merchants_id_fk" FOREIGN KEY ("merchantId") REFERENCES "sera_demo"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sera_demo"."webhook_logs" ADD CONSTRAINT "webhook_logs_txId_transactions_id_fk" FOREIGN KEY ("txId") REFERENCES "sera_demo"."transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_api_key_configs_merchant" ON "sera_demo"."api_key_configs" USING btree ("merchantId");--> statement-breakpoint
CREATE INDEX "idx_compliance_logs_merchant_created" ON "sera_demo"."compliance_screening_logs" USING btree ("merchantId","createdAt");--> statement-breakpoint
CREATE INDEX "idx_compliance_logs_address_created" ON "sera_demo"."compliance_screening_logs" USING btree ("address","createdAt");--> statement-breakpoint
CREATE INDEX "idx_menu_items_menu" ON "sera_demo"."menu_items" USING btree ("menuId");--> statement-breakpoint
CREATE INDEX "idx_menu_orders_merchant_created" ON "sera_demo"."menu_orders" USING btree ("merchantId","createdAt");--> statement-breakpoint
CREATE INDEX "idx_menu_orders_menu_created" ON "sera_demo"."menu_orders" USING btree ("menuId","createdAt");--> statement-breakpoint
CREATE INDEX "idx_menu_orders_payment" ON "sera_demo"."menu_orders" USING btree ("paymentId");--> statement-breakpoint
CREATE INDEX "idx_menus_merchant" ON "sera_demo"."menus" USING btree ("merchantId");--> statement-breakpoint
CREATE INDEX "idx_qr_requests_merchant_chain_created" ON "sera_demo"."merchant_qr_requests" USING btree ("merchantId","chainId","createdAt","id");--> statement-breakpoint
CREATE INDEX "idx_merchants_wallet" ON "sera_demo"."merchants" USING btree ("walletAddress");--> statement-breakpoint
CREATE INDEX "idx_payment_intents_merchant_created" ON "sera_demo"."payment_intents" USING btree ("merchantId","createdAt");--> statement-breakpoint
CREATE INDEX "idx_payment_intents_status" ON "sera_demo"."payment_intents" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_payment_intents_transaction" ON "sera_demo"."payment_intents" USING btree ("transactionId");--> statement-breakpoint
CREATE INDEX "idx_sera_api_logs_merchant_created" ON "sera_demo"."sera_api_request_logs" USING btree ("merchantId","createdAt");--> statement-breakpoint
CREATE INDEX "idx_sera_api_logs_endpoint_created" ON "sera_demo"."sera_api_request_logs" USING btree ("endpoint","createdAt");--> statement-breakpoint
CREATE INDEX "idx_sub_wallets_merchant" ON "sera_demo"."sub_wallets" USING btree ("merchantId");--> statement-breakpoint
CREATE INDEX "idx_sub_wallets_address" ON "sera_demo"."sub_wallets" USING btree ("address");--> statement-breakpoint
CREATE INDEX "idx_tx_merchant_created" ON "sera_demo"."transactions" USING btree ("merchantId","createdAt");--> statement-breakpoint
CREATE INDEX "idx_tx_from_address" ON "sera_demo"."transactions" USING btree ("fromAddress");--> statement-breakpoint
CREATE INDEX "idx_tx_to_address_created" ON "sera_demo"."transactions" USING btree ("toAddress","createdAt");--> statement-breakpoint
CREATE INDEX "idx_tx_status_verified" ON "sera_demo"."transactions" USING btree ("status","verified");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_tx_direct_tx_hash" ON "sera_demo"."transactions" USING btree (lower("txHash")) WHERE "sera_demo"."transactions"."intentHash" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_tx_quote_uuid" ON "sera_demo"."transactions" USING btree ("quoteUuid");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_tx_route_uuid" ON "sera_demo"."transactions" USING btree ("routeUuid");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_tx_intent_hash" ON "sera_demo"."transactions" USING btree ("intentHash");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_tx_trade_id" ON "sera_demo"."transactions" USING btree ("tradeId");--> statement-breakpoint
CREATE INDEX "idx_transactions_qr_request_created" ON "sera_demo"."transactions" USING btree ("qrRequestId","createdAt","id") WHERE "sera_demo"."transactions"."qrRequestId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_tx_active_checkout_attempt_key" ON "sera_demo"."transactions" USING btree (lower(btrim("checkoutAttemptKey"))) WHERE "sera_demo"."transactions"."checkoutAttemptKey" IS NOT NULL AND "sera_demo"."transactions"."status" IN ('pending', 'confirming');--> statement-breakpoint
CREATE INDEX "idx_tx_submit_state_updated" ON "sera_demo"."transactions" USING btree ("submitState","updatedAt");--> statement-breakpoint
CREATE INDEX "idx_tx_settlement_hash" ON "sera_demo"."transactions" USING btree ("settlementTxHash");--> statement-breakpoint
CREATE INDEX "idx_tx_sera_vault_chain" ON "sera_demo"."transactions" USING btree ("chainId","seraVaultAddress");--> statement-breakpoint
CREATE INDEX "idx_wh_logs_merchant" ON "sera_demo"."webhook_logs" USING btree ("merchantId","sentAt");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "sera_demo"."normalize_transaction_hashes"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, sera_demo
AS $normalize_transaction_hashes$
BEGIN
  IF NEW."txHash" IS NOT NULL THEN
    NEW."txHash" := lower(btrim(NEW."txHash"));
  END IF;
  IF NEW."settlementTxHash" IS NOT NULL THEN
    NEW."settlementTxHash" := lower(btrim(NEW."settlementTxHash"));
  END IF;
  RETURN NEW;
END;
$normalize_transaction_hashes$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_normalize_transaction_hashes" ON "sera_demo"."transactions";--> statement-breakpoint
CREATE TRIGGER "trg_normalize_transaction_hashes"
  BEFORE INSERT OR UPDATE OF "txHash", "settlementTxHash" ON "sera_demo"."transactions"
  FOR EACH ROW EXECUTE FUNCTION "sera_demo"."normalize_transaction_hashes"();--> statement-breakpoint

-- The ownership row's primary key is the concurrency primitive. PostgreSQL
-- waits for an uncommitted competing insert before ON CONFLICT returns, so two
-- replicas cannot both commit incompatible terminal owners.
CREATE OR REPLACE FUNCTION "sera_demo"."enforce_transaction_hash_ownership"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, sera_demo
AS $enforce_transaction_hash_ownership$
DECLARE
  new_hash text;
  new_kind text;
  existing_kind text;
  existing_direct_transaction_id text;
BEGIN
  IF NEW."intentHash" IS NULL
      AND NEW."status" = 'confirmed'
      AND NEW."verified" = 1
      AND NEW."txHash" ~ '^0x[0-9a-f]{64}$'
    THEN
      new_hash := lower(NEW."txHash");
      new_kind := 'direct';
    ELSIF NEW."quoteUuid" IS NOT NULL
      AND NEW."intentHash" ~* '^0x[0-9a-f]{64}$'
      AND NEW."status" = 'confirmed'
      AND NEW."verified" = 1
      AND NEW."submitState" = 'settled'
      AND NEW."txHash" ~ '^0x[0-9a-f]{64}$'
      AND NEW."settlementTxHash" = NEW."txHash"
    THEN
      new_hash := NEW."txHash";
      new_kind := 'sera';
  END IF;

  IF new_hash IS NOT NULL THEN
    INSERT INTO "sera_demo"."transaction_hash_ownership" ("txHash", "ownerKind", "directTransactionId")
    VALUES (
      new_hash,
      new_kind,
      CASE WHEN new_kind = 'direct' THEN NEW."id" ELSE NULL END
    )
    ON CONFLICT ("txHash") DO NOTHING;

    SELECT ownership."ownerKind", ownership."directTransactionId"
    INTO existing_kind, existing_direct_transaction_id
    FROM "sera_demo"."transaction_hash_ownership" AS ownership
    WHERE ownership."txHash" = new_hash
    FOR UPDATE;

    IF existing_kind IS DISTINCT FROM new_kind
      OR (new_kind = 'direct' AND existing_direct_transaction_id IS DISTINCT FROM NEW."id")
    THEN
      RAISE EXCEPTION 'Transaction hash % is already owned by %', new_hash, existing_kind
        USING ERRCODE = '23505', CONSTRAINT = 'transaction_hash_terminal_owner';
    END IF;
  END IF;

  RETURN NEW;
END;
$enforce_transaction_hash_ownership$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_enforce_transaction_hash_ownership" ON "sera_demo"."transactions";--> statement-breakpoint
CREATE TRIGGER "trg_enforce_transaction_hash_ownership"
  AFTER INSERT OR UPDATE OF
    "txHash", "settlementTxHash", "intentHash", "quoteUuid", "status", "verified", "submitState"
  ON "sera_demo"."transactions"
  FOR EACH ROW EXECUTE FUNCTION "sera_demo"."enforce_transaction_hash_ownership"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "sera_demo"."normalize_checkout_attempt_key"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, sera_demo
AS $normalize_checkout_attempt_key$
BEGIN
	IF NEW."checkoutAttemptKey" IS NOT NULL THEN
		NEW."checkoutAttemptKey" := NULLIF(lower(btrim(NEW."checkoutAttemptKey")), '');
	END IF;
	RETURN NEW;
END;
$normalize_checkout_attempt_key$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_normalize_checkout_attempt_key" ON "sera_demo"."transactions";--> statement-breakpoint
CREATE TRIGGER "trg_normalize_checkout_attempt_key"
	BEFORE INSERT OR UPDATE OF "checkoutAttemptKey" ON "sera_demo"."transactions"
	FOR EACH ROW EXECUTE FUNCTION "sera_demo"."normalize_checkout_attempt_key"();
