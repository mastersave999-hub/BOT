import type { Metadata, Viewport } from 'next';
import { connection } from 'next/server';
import { ClerkAuthProvider } from '../components/auth/ClerkAuthProvider';
import './globals.css';

export const metadata: Metadata = {
  title: 'Battle of Talingchan Online | ศึกตลิ่งชัน ออนไลน์',
  description: 'Official Online Web Client for Thai Trading Card Game - Battle of Talingchan',
  manifest: '/manifest.webmanifest',
  applicationName: 'Battle of Talingchan',
  appleWebApp: {
    capable: true,
    title: 'Battle of Talingchan',
    statusBarStyle: 'black-translucent',
  },
  icons: {
    icon: [
      { url: '/icons/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: '/apple-touch-icon.png',
  },
};

export const viewport: Viewport = {
  themeColor: '#0E1116',
  viewportFit: 'cover',
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await connection();
  const publishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

  return (
    <html lang="th">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Kanit:ital,wght@0,300;0,400;0,500;0,600;0,700;0,800;1,400&family=Mali:wght@600;700&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="antialiased bg-[#0E1116] text-slate-100 overflow-x-hidden font-kanit">
        <ClerkAuthProvider publishableKey={publishableKey}>{children}</ClerkAuthProvider>
      </body>
    </html>
  );
}
