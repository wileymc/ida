import { Toaster as SonnerToaster, type ToasterProps } from "sonner";

/** IDA notifications, styled by the foundation theme and anchored bottom-right. */
export function Toaster(props: ToasterProps) {
  return <SonnerToaster position="bottom-right" richColors closeButton offset="16px" {...props} />;
}

export { toast } from "sonner";
