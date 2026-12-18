export default function CreatorsLayout({ children }: LayoutProps<"/creators">) {
  // The operator pages read every conversation with the backend key. A public deployment has no
  // key, so these pages stay closed there and only the demo is reachable.
  if (!process.env.API_KEY) {
    return (
      <div className="min-h-full flex-1 bg-[#161616] px-6 py-16 text-zinc-100">
        <p className="mx-auto max-w-xl text-sm text-zinc-400">The operator pages are off on this deployment. The public demo is at the home page.</p>
      </div>
    );
  }
  return <div className="min-h-full flex-1 bg-[#161616] text-zinc-100">{children}</div>;
}
