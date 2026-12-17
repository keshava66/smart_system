// Suite facts for the welcome screen and the gate.
import databaseIcon from '/icons/JJ_Icon_Database_RGB.svg';
import checkIcon from '/icons/JJ_Icon_Check_RGB.svg';
import analysisIcon from '/icons/JJ_Icon_Analysis_RGB.svg';
import recordsIcon from '/icons/JJ_Icon_Records_Information_RGB.svg';
import safetyIcon from '/icons/JJ_Icon_Safety.svg';
import chevronIcon from '/icons/JJ_Icon_Chevron_Right.svg';
import logo from '/sh_logo.png';

export { chevronIcon, logo };

// Every suite the engine has, in picker order. `shape` is the core's form in the gate.
export const SUITES = {
  IT_Checks: {
    name: 'IT Checks', icon: databaseIcon, color: '#004685', shape: 1,
    desc: 'Compare row counts, schemas and data constraints.',
  },
  Data_Validation: {
    name: 'Data Validation', icon: checkIcon, color: '#0f68b2', shape: 2, beta: true,
    desc: 'Verify field mappings and values from source to target.',
  },
  Business_defined_checks: {
    name: 'Business Defined Checks', icon: analysisIcon, color: '#ff6017', shape: 3,
    desc: 'Apply custom rules tailored to your business domain.',
  },
  IND_CTA_DQ: {
    name: 'IND/CTA Data Quality', icon: recordsIcon, color: '#8c3bbb', shape: 4,
    desc: 'Track issues, recurring rule failures and name matches.',
  },
  Safety_DQ: {
    name: 'Safety', icon: safetyIcon, color: '#328714', shape: 5,
    desc: 'Review pass rates by quality dimension, domain and rule.',
  },
};

// Safety's pass-rate bars rest at these levels and drift around them.
export const SAFETY_RATES = [0.62, 0.8, 0.5];
