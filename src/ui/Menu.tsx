import type { ReactElement, ReactNode } from 'react'
import { cn } from 'cn'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ContextMenu as UiContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu'

export type MenuItemSpec = {
  key: string
  label: ReactNode
  description?: string
  danger?: boolean
  disabled?: boolean
  closeOnClick?: boolean
  onSelect: () => void
}

export type MenuProps = {
  trigger: ReactElement
  items: MenuItemSpec[]
  align?: 'start' | 'end'
  header?: ReactNode
  className?: string
  onOpenChange?: (open: boolean) => void
}

export type ContextMenuProps = {
  trigger: ReactElement
  items: MenuItemSpec[]
  disabled?: boolean
  className?: string
  onOpenChange?: (open: boolean) => void
}

const MENU_ITEM = 'hiven-ui-menu-item min-h-8 px-2.5 py-1.5 text-base'
const POPUP = 'hiven-ui-select-menu max-h-80 overflow-y-auto p-1'

/** Menu-row text: label plus optional description, shared by dropdown and context menus. */
function MenuItemText({ item }: { item: MenuItemSpec }) {
  return (
    <span className="flex min-w-0 flex-col items-start gap-0.5">
      <span className="hiven-ui-menu-item-label min-w-0">{item.label}</span>
      {item.description ? <span className="hiven-ui-menu-item-desc text-sm text-muted-foreground">{item.description}</span> : null}
    </span>
  )
}

export function Menu({ trigger, items, align = 'end', header, className, onOpenChange }: MenuProps) {
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent className={cn(POPUP, 'hiven-ui-menu min-w-44', className)} sideOffset={6} align={align}>
        {header ? <div className="hiven-ui-menu-header px-2.5 py-1.5 text-sm text-muted-foreground">{header}</div> : null}
        {items.map((item) => (
          <DropdownMenuItem
            key={item.key}
            className={cn(MENU_ITEM, item.danger && 'is-danger')}
            variant={item.danger ? 'destructive' : 'default'}
            disabled={item.disabled}
            closeOnClick={item.closeOnClick}
            onClick={item.onSelect}
          >
            <MenuItemText item={item} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ContextMenu({ trigger, items, disabled, className, onOpenChange }: ContextMenuProps) {
  return (
    <UiContextMenu disabled={disabled} onOpenChange={onOpenChange}>
      <ContextMenuTrigger render={trigger} />
      <ContextMenuContent className={cn(POPUP, 'hiven-ui-menu min-w-44', className)} sideOffset={4}>
        {items.map((item) => (
          <ContextMenuItem
            key={item.key}
            className={cn(MENU_ITEM, item.danger && 'is-danger')}
            variant={item.danger ? 'destructive' : 'default'}
            disabled={item.disabled}
            closeOnClick={item.closeOnClick}
            onClick={item.onSelect}
          >
            <MenuItemText item={item} />
          </ContextMenuItem>
        ))}
      </ContextMenuContent>
    </UiContextMenu>
  )
}
