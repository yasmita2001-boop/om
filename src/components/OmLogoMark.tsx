import React from 'react';
import ombinjaLogo from '../assets/ombinja-logo.png';

interface OmLogoMarkProps {
  className?: string;
}

export const OmLogoMark: React.FC<OmLogoMarkProps> = ({ className = '' }) => (
  <span className={`om-logo-mark ${className}`} aria-hidden="true">
    <img src={ombinjaLogo} alt="" />
  </span>
);
