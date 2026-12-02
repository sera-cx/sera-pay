import { useCallback, useState } from "react";
import { DEFAULT_MERCHANT_NAME } from "@shared/merchant-name";
import { Pencil } from "lucide-react";
import { LogoAvatar, SettingsModal } from "@/components/MerchantBrandingEditor";
import { useMerchantBranding } from "./use-merchant-branding";

import { MerchantProfilePlaceholder } from "./WidgetSkeleton";

export default function MerchantProfileHeader() {
  const { profile, saveProfile } = useMerchantBranding();
  const [editing, setEditing] = useState(false);
  const close = useCallback(() => setEditing(false), []);
  const data = profile.data;
  if (!data && profile.isError) {
    return <div className="si-store-header" role="status">
      <span>{profile.error?.message || "Couldn’t load your store profile."}</span>
      <button className="si-button" type="button" onClick={() => void profile.refetch()} disabled={profile.isFetching}>Retry</button>
    </div>;
  }
  if (!data) return <MerchantProfilePlaceholder />;
  const name = data.name || DEFAULT_MERCHANT_NAME;
  return (
    <div className="si-store-header">
      <LogoAvatar logoData={data.logoData || ""} merchantName={name} accountReady saveProfile={saveProfile} />
      <strong className="si-store-name">{name}</strong>
      <button className="si-store-edit" type="button" onClick={() => setEditing(true)} aria-label="Edit merchant settings">
        <Pencil size={12} aria-hidden="true" /> Edit
      </button>
      {editing && <SettingsModal onClose={close} accountReady saveProfile={saveProfile}
        initialName={name} initialLogo={data.logoData || ""}
        qrFgColor={data.qrFgColor || undefined} qrBgColor={data.qrBgColor || undefined}
        qrStyle={data.qrStyle || undefined} qrMode={data.qrMode || undefined}
      />}
    </div>
  );
}
