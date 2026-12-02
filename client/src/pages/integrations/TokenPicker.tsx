import { Fragment, useMemo, useState } from "react";
import { Check, ChevronDown, Coins, RotateCw } from "lucide-react";
import { StablecoinLogo } from "@/pages/integrations/StablecoinLogo";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { BalanceAmount, type TokenBalances } from "./TokenBalance";
import { currencyName, groupTokens, tokenCurrencyCode } from "./token-groups";
import type { WidgetToken } from "./widget-api";

const customerChoiceLabel = "Any coins";

function TokenIcon({
  symbol,
  lazy = false,
}: {
  symbol: string;
  lazy?: boolean;
}) {
  return (
    <span className="si-token-icon" aria-hidden="true">
      <StablecoinLogo symbol={symbol} loading={lazy ? "lazy" : "eager"} />
    </span>
  );
}

export function TokenPicker({
  id,
  label,
  token,
  tokens,
  onChange,
  disabled,
  holdings,
  allowAny = false,
  fundedFirst = false,
  showVault = false,
}: {
  id: string;
  label: string;
  token: WidgetToken | null;
  tokens: WidgetToken[];
  onChange: (address: string) => void;
  disabled: boolean;
  holdings: TokenBalances;
  allowAny?: boolean;
  fundedFirst?: boolean;
  showVault?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const groups = useMemo(
    () =>
      open ? groupTokens(tokens, search, holdings.balances, fundedFirst) : [],
    [open, tokens, search, holdings.balances, fundedFirst],
  );
  const duplicateSymbols = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const item of tokens) {
      const symbol = item.symbol.toUpperCase();
      if (seen.has(symbol)) duplicates.add(symbol);
      seen.add(symbol);
    }
    return duplicates;
  }, [tokens]);
  const showFundedGroups = fundedFirst && groups.some((group) => group.funded);
  const balances = showVault ? holdings.vaultBalances : holdings.balances;
  const status = showVault ? holdings.vaultStatus : holdings.status;
  const balanceLabel = showVault ? "Available in vault" : "Wallet balance";
  const query = search.trim().toLowerCase();
  const showAny = allowAny && [customerChoiceLabel.toLowerCase(), "customer chooses"].some(term => term.includes(query));
  const selectedLabel = token?.symbol ?? (allowAny ? customerChoiceLabel : "Choose token");
  const footerLabel = showVault ? "Vault and wallet balances" : balanceLabel;

  function choose(address: string) {
    onChange(address);
    setSearch("");
    setOpen(false);
  }

  return (
    <Popover
      open={open && !disabled}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger
        id={id}
        type="button"
        disabled={disabled}
        className="si-token-trigger"
        aria-label={`${label}: ${selectedLabel}`}
        title={selectedLabel}
      >
        {token ? (
          <TokenIcon symbol={token.symbol} />
        ) : (
          <Coins size={18} aria-hidden="true" />
        )}
        <span className="si-token-name">
          <span className="si-token-symbol">{selectedLabel}</span>
          {token && (
            <span className="si-token-market">
              {currencyName(tokenCurrencyCode(token))}
            </span>
          )}
        </span>
        <ChevronDown
          className="si-token-chevron"
          size={15}
          aria-hidden="true"
        />
      </PopoverTrigger>
      <PopoverContent
        className="si-token-popover"
        aria-label={label}
        align="start"
        sideOffset={6}
        collisionPadding={12}
      >
        <Command shouldFilter={false} loop label={label}>
          <CommandInput
            autoFocus
            aria-label="Search tokens"
            placeholder="Search by name or symbol"
            value={search}
            onValueChange={setSearch}
          />
          <CommandList className="si-token-list">
            <CommandEmpty>No matching tokens</CommandEmpty>
            {showAny && (
              <CommandItem
                className="si-any-token"
                value="any"
                onSelect={() => choose("")}
              >
                <span className="si-token-icon">
                  <Coins size={18} aria-hidden="true" />
                </span>
                {customerChoiceLabel}{" "}
                {!token && (
                  <Check
                    className="si-token-selected"
                    size={15}
                    aria-label="Current token"
                  />
                )}
              </CommandItem>
            )}
            {groups.map((group, index) => (
              <Fragment key={`${group.funded}-${group.code}`}>
                {showFundedGroups &&
                  (index === 0 ||
                    groups[index - 1].funded !== group.funded) && (
                    <div className="si-token-partition">
                      {group.funded ? "In your wallet" : "Other tokens"}
                    </div>
                  )}
                <CommandGroup
                  value={`${group.funded}-${group.code}`}
                  heading={
                    <>
                      <span aria-hidden="true">{group.flag}</span> {group.name}
                      {group.name !== group.code && ` (${group.code})`}
                    </>
                  }
                >
                  {group.tokens.map((item) => (
                    <CommandItem
                      key={item.address}
                      value={item.address}
                      onSelect={() => choose(item.address)}
                      data-current={item.address === token?.address}
                      title={item.address}
                    >
                      <TokenIcon symbol={item.symbol} lazy />
                      <span className="si-token-name">
                        <span className="si-token-option-symbol">
                          {item.symbol}
                        </span>
                        <span className="si-token-currency">
                          {group.code}
                          {duplicateSymbols.has(item.symbol.toUpperCase()) &&
                            ` · ${item.address.slice(0, 6)}…${item.address.slice(-4)}`}
                        </span>
                      </span>
                      {status !== "guest" && (
                        <span className="si-token-row-balance">
                          <span>
                            {showVault && "Vault "}
                            <BalanceAmount
                              token={item}
                              raw={balances.get(item.address)}
                              status={status}
                              label={balanceLabel}
                            />
                          </span>
                          {showVault && (
                            <small>
                              Wallet{" "}
                              <BalanceAmount
                                token={item}
                                raw={holdings.balances.get(item.address)}
                                status={holdings.status}
                                label="Wallet balance"
                              />
                            </small>
                          )}
                        </span>
                      )}
                      {item.address === token?.address && (
                        <Check
                          className="si-token-selected"
                          size={15}
                          aria-label="Current token"
                        />
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              </Fragment>
            ))}
          </CommandList>
        </Command>
        <div className="si-token-balance-footer">
          <span>
            {status === "guest"
              ? "Log in to see balances"
              : status === "credential-required"
                ? holdings.enableAccess
                  ? <button type="button" className="si-enable-balances" disabled={holdings.enabling} onClick={() => { setOpen(false); void holdings.enableAccess?.(); }}>
                      {holdings.enabling ? "Connecting…" : "Enable balances for this network"}
                    </button>
                  : holdings.keyLimitReached ? "Review wallet access keys to enable balances" : "Reconnect your wallet to enable balances"
                : status === "unavailable"
                ? showVault
                  ? "Vault balance unavailable"
                  : "Wallet balance unavailable"
                : footerLabel}
          </span>
          {status !== "guest" && (
            <button
              type="button"
              aria-label="Refresh balances"
              title="Refresh balances"
              disabled={status === "loading"}
              onClick={() => void holdings.refetch()}
            >
              <RotateCw size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
