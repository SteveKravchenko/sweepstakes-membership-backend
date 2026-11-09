/**
 * MemberSettings (M3.3): put ONE on each member page (dashboard, account). It tells the
 * MemberOverrides which server to use and where the login page is (overrides can't have their
 * own properties). Invisible on the live page; on the canvas it shows a small label.
 *
 * @framerSupportedLayoutWidth auto
 * @framerSupportedLayoutHeight auto
 */
import { useEffect } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import {
  isDesignMode,
  memberSettings,
  DEFAULT_SERVER,
  serverControls,
  useApiBase,
  type ServerProps,
} from './VfgUi.tsx';

interface Props extends ServerProps {
  loginPath?: string;
  showCanvasLabel?: boolean;
}

export default function MemberSettings(props: Props) {
  const { loginPath = '/login', server = DEFAULT_SERVER } = props;
  const base = useApiBase(props);
  const design = isDesignMode();

  useEffect(() => {
    if (!design && base) memberSettings.set({ base, loginPath });
  }, [design, base, loginPath]);

  if (!design || props.showCanvasLabel === false) return null;
  return (
    <div
      style={{
        font: '12px/1.4 sans-serif',
        padding: '4px 8px',
        borderRadius: 4,
        background: base ? '#EEF4FF' : '#FEE4E2',
        color: '#1D2433',
      }}
    >
      Member data · {base ? `${server} server` : 'set the Server URL'}
    </div>
  );
}

addPropertyControls(MemberSettings, {
  ...serverControls,
  showCanvasLabel: { type: ControlType.Boolean, title: 'Canvas label', defaultValue: true },
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
});
