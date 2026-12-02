import { ENV as appEnv } from "../../_core/env";

// The demos use distinct checkout routes, wallet credentials and storage on both networks.
export const ENV = { ...appEnv, seraEnableTestnet: true };
