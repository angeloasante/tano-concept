export default function DemoLayout({ children }: LayoutProps<"/demo">) {
  return <div className="min-h-full flex-1 bg-[#161616] text-zinc-100">{children}</div>;
}
