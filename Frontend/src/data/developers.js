/**
 * Centralized Development Team configuration for the SylloMetry Footer modal.
 *
 * Supported fields for each developer entry:
 * - id {string}           Unique stable identifier
 * - name {string}         Full name (required to display a card)
 * - role {string}         Optional development role (e.g. "Full-Stack Developer")
 * - photo {string}        Optional profile photograph URL or public asset path (e.g. "/team/name.jpg")
 * - description {string}  Optional short bio or contribution summary
 * - github {string}       Optional GitHub profile URL
 * - linkedin {string}     Optional LinkedIn profile URL
 * - portfolio {string}    Optional personal portfolio website URL
 *
 * Any field left empty ("") or omitted will be hidden automatically in the modal.
 * Add additional team members by appending new objects to DEVELOPERS below.
 */
export const DEVELOPERS = [
  {
    id: 'saini-paul',
    name: 'Saini Paul',
    role: 'Product & Frontend Designer',
    photo: '/developers/Saini Paul.jpeg',
    github: 'https://github.com/Saini-Codes',
    linkedin: 'https://www.linkedin.com/in/saini-codes/',
    portfolio: 'https://sainipaul.vercel.app/',
  },
    {
    id: 'jit-hazra',
    name: 'Jit Hazra',
    role: 'AI & Systems Architect',
    photo: '/developers/Jit Hazra.jpeg',
    github: 'https://github.com/Jit-codes-ez',
    linkedin: 'https://www.linkedin.com/in/jit-hazra/',
    portfolio: 'https://jithazra.vercel.app/',
  },
];
