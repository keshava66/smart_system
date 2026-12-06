import React from 'react';
import { cn } from '../utils/cn';

// The app name, the same everywhere: GRA - SmartHub. Size comes from className.
const Brand = ({ className }) => (
  <span className={cn('whitespace-nowrap font-johnson-display', className)}>
    <span className="font-bold text-jj-red">GRA</span>
    <span className="text-jj-gray-07">{' - SmartHub'}</span>
  </span>
);

export default Brand;
