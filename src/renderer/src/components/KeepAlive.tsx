import {
  createContext,
  useContext,
  useEffect,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';

/** 子树经此 context 感知当前视图可见性（隐藏即暂停轮询等后台活动） */
const KeepAliveActiveContext = createContext(true);

/** 视图是否当前可见：由 KeepAlive 下发，子树不再需要调用方单独传 visible prop */
export function useKeepAliveActive(): boolean {
  return useContext(KeepAliveActiveContext);
}

interface KeepAliveProps {
  /** 视图是否当前可见 */
  active: boolean;
  /** 可见时的 display 值（默认 block；flex 布局传 'flex'） */
  display?: 'block' | 'flex';
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

/**
 * 已访问视图保持挂载：首次可见后常驻组件树，隐藏时 display:none（不重新挂载、
 * 不重复 IPC、无重复入场动画）。「隐藏即暂停」的语义经 context 收敛到一处，
 * 子树用 useKeepAliveActive() 感知可见性。
 */
export function KeepAlive({
  active,
  display = 'block',
  className,
  style,
  children,
}: KeepAliveProps) {
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active && !visited) setVisited(true);
  }, [active, visited]);
  if (!visited) return null;
  return (
    <KeepAliveActiveContext.Provider value={active}>
      <div className={className} style={{ ...style, display: active ? display : 'none' }}>
        {children}
      </div>
    </KeepAliveActiveContext.Provider>
  );
}
