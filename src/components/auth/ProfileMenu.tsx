'use client'

import { useClerk } from '@clerk/nextjs'
import { LogOut, User } from 'lucide-react'
import type { UserAccount } from '../../engine/authTypes'

interface ProfileMenuProps {
  user: UserAccount
  onLogout: () => void
  variant?: 'dark' | 'notebook'
}

export function ProfileMenu({ user, onLogout, variant = 'dark' }: ProfileMenuProps) {
  const clerk = useClerk()
  const isNotebook = variant === 'notebook'

  return (
    <div
      className={
        isNotebook
          ? 'flex min-h-9 items-center gap-1.5 rounded-full border-2 border-white bg-white px-2.5 py-1 text-black shadow-sm'
          : 'flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1'
      }
    >
      <button
        type="button"
        onClick={() => { if (clerk.loaded) clerk.openUserProfile() }}
        aria-label={`แก้ไขโปรไฟล์ ${user.username}`}
        className={
          isNotebook
            ? 'flex items-center gap-1.5 whitespace-nowrap text-xs font-black text-black'
            : 'flex items-center gap-1.5 text-xs font-semibold text-amber-400'
        }
      >
        <Avatar user={user} isNotebook={isNotebook} />
        <span className="max-w-[6.5rem] truncate">{user.username}</span>
      </button>
      <button
        type="button"
        onClick={onLogout}
        aria-label="ออกจากระบบ"
        title="ออกจากระบบ"
        className={
          isNotebook
            ? 'rounded-full p-1 text-neutral-600 transition hover:bg-red-50 hover:text-red-600'
            : 'rounded p-1 text-slate-500 transition hover:text-red-400'
        }
      >
        <LogOut aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

function Avatar({ user, isNotebook }: { user: UserAccount; isNotebook: boolean }) {
  return user.avatarUrl ? (
    <img
      src={user.avatarUrl}
      alt=""
      className={
        isNotebook
          ? 'h-6 w-6 rounded-full border border-black object-cover'
          : 'h-7 w-7 rounded-full border border-amber-500/50 object-cover'
      }
    />
  ) : (
    <span
      aria-hidden="true"
      className={
        isNotebook
          ? 'flex h-6 w-6 items-center justify-center rounded-full border border-black bg-amber-300 text-black'
          : 'flex h-7 w-7 items-center justify-center rounded-full border border-slate-700 bg-slate-800 text-amber-400'
      }
    >
      <User className="h-3.5 w-3.5" />
    </span>
  )
}
