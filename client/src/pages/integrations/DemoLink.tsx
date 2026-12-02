import { useDemoNavigation } from "./DemoNavigation";
import { ArrowRight } from "lucide-react";
import { Link } from "wouter";
import { widgetDemoPath } from "@shared/integration-widget";
import { catalog, type Flow } from "./catalog";
import { useWidgetNetwork } from "./WidgetNetwork";

export function DemoLink({ flow }: { flow: Flow }) {
  const { network } = useWidgetNetwork();
  const demo = useDemoNavigation();
  if (!demo.allowed) return null;
  return (
    <Link
      className="si-button si-primary si-guide-demo-link"
      href={demo.href(widgetDemoPath(flow, network ?? "sepolia"))}
      aria-label={`Open demo for ${catalog[flow].title}`}
    >
      Open demo <ArrowRight size={18} aria-hidden="true" />
    </Link>
  );
}
