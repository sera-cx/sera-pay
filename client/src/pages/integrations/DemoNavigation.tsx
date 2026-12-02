import { createContext, useContext, type ReactNode } from "react";
import { isDemoAccessAllowed, withDemoAccess } from "@shared/demo-access";

const DemoNavigation = createContext({
  allowed: false,
  href: (path: string) => path,
});

export function DemoNavigationProvider({
  hostname, search, children,
}: {
  hostname: string;
  search: string | URLSearchParams;
  children: ReactNode;
}) {
  const navigation = {
    allowed: isDemoAccessAllowed(hostname, search),
    href: (path: string) => withDemoAccess(path, search),
  };
  return <DemoNavigation.Provider value={navigation}>{children}</DemoNavigation.Provider>;
}

export function useDemoNavigation() {
  return useContext(DemoNavigation);
}
