import React, { useState } from 'react';
import { ShieldCheck, Mail, Globe } from 'lucide-react';
import { Link } from 'react-router-dom';
import { DEVELOPERS } from '@/data/developers';

function GithubIcon({ className = 'w-4 h-4' }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </svg>
  );
}

function LinkedinIcon({ className = 'w-4 h-4' }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z" />
      <rect width="4" height="12" x="2" y="9" />
      <circle cx="4" cy="4" r="2" />
    </svg>
  );
}

function normalizeExternalUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function getInitials(name) {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function InlineDeveloperItem({ developer }) {
  const [imgFailed, setImgFailed] = useState(false);

  const name = typeof developer?.name === 'string' ? developer.name.trim() : '';
  if (!name) return null;

  const role = typeof developer?.role === 'string' ? developer.role.trim() : '';
  const description =
    typeof developer?.description === 'string' ? developer.description.trim() : '';
  const photo = typeof developer?.photo === 'string' ? developer.photo.trim() : '';
  const showPhoto = Boolean(photo) && !imgFailed;

  const socialLinks = [
    {
      key: 'github',
      label: `${name} on GitHub`,
      url: normalizeExternalUrl(developer?.github),
      Icon: GithubIcon,
    },
    {
      key: 'linkedin',
      label: `${name} on LinkedIn`,
      url: normalizeExternalUrl(developer?.linkedin),
      Icon: LinkedinIcon,
    },
    {
      key: 'portfolio',
      label: `${name} personal website`,
      url: normalizeExternalUrl(developer?.portfolio),
      Icon: Globe,
    },
  ].filter((item) => Boolean(item.url));

  return (
    <li className="flex items-start gap-3">
      {showPhoto ? (
        <img
          src={photo}
          alt={`${name} profile photograph`}
          onError={() => setImgFailed(true)}
          className="h-12 w-12 shrink-0 rounded-full border border-[#850E35]/20 object-cover bg-white"
        />
      ) : (
        <div
          aria-hidden="true"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[#850E35]/20 bg-[#850E35] text-xs font-bold tracking-wider text-[#FFFBF1]"
        >
          {getInitials(name)}
        </div>
      )}

      <div className="min-w-0 space-y-1">
        <div className="text-sm font-bold text-[#850E35] leading-snug">{name}</div>

        {role && (
          <div className="text-[11px] font-medium text-[#850E35]/75 leading-snug">{role}</div>
        )}

        {description && (
          <p className="text-[11px] text-[#850E35]/65 leading-relaxed">{description}</p>
        )}

        {socialLinks.length > 0 && (
          <div className="flex items-center gap-2 pt-0.5">
            {socialLinks.map(({ key, label, url, Icon: SocialIcon }) => (
              <a
                key={key}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={label}
                title={label}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#850E35]/20 bg-white/70 text-[#850E35] transition-all duration-200 hover:bg-[#850E35] hover:text-[#FFFBF1] hover:border-[#850E35] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#850E35]"
              >
                <SocialIcon className="h-3.5 w-3.5" />
              </a>
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

export default function Footer() {
  const developers = Array.isArray(DEVELOPERS)
    ? DEVELOPERS.filter((dev) => typeof dev?.name === 'string' && dev.name.trim())
    : [];

  return (
    <footer className="bg-[#FFF5E4]/80 border-t border-[#850E35]/15 text-[#850E35]/70 text-xs py-14">
      <div className="max-w-7xl mx-auto px-4 sm:px-2 lg:px-2">
        <div className="flex flex-col md:flex-row md:justify-between gap-10 mb-12">
          {/* Brand & Tagline */}
          <div className="space-y-3">
            <a href="/" className="inline-block select-none group">
              <img
                src="/banner.png"
                alt="SylloMetry Logo"
                className="h-10 sm:h-14 md:h-16 w-auto max-w-[220px] sm:max-w-none object-contain transition-transform duration-200 group-hover:scale-105"
              />
            </a>

            <div className="pt-2 text-[15px] text-[#850E35]/60 font-mono flex items-center gap-1.5 font-bold">
              <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[#850E35]" />
              <span className="font-bold sm:whitespace-nowrap">
                Curriculum evolved by AI, Validated by industry.
              </span>
            </div>
          </div>

          {/* Resources Column */}
          <div>
            <div className="font-bold uppercase tracking-wider text-[#850E35] text-[11px] mb-3">
              RESOURCES
            </div>
            <ul className="space-y-2 text-[#850E35]/70">
              <li>
                <Link to="/documentation" className="hover:text-[#850E35] transition-colors font-medium">
                  Documentation
                </Link>
              </li>
              <li>
                <Link to="/faq" className="hover:text-[#850E35] transition-colors font-medium">
                  FAQ & Support
                </Link>
              </li>
            </ul>
          </div>

          {/* Legal & Trust Column */}
          <div className="flex flex-col justify-between">
            <div>
              <div className="font-bold uppercase tracking-wider text-[#850E35] text-[11px] mb-3">
                LEGAL & TRUST
              </div>
              <ul className="space-y-2 text-[#850E35]/70">
                <li>
                  <Link to="/privacy" className="hover:text-[#850E35] transition-colors font-medium">
                    Privacy Policy
                  </Link>
                </li>
                <li>
                  <Link to="/terms" className="hover:text-[#850E35] transition-colors font-medium">
                    Terms of Service
                  </Link>
                </li>
              </ul>
            </div>

            {/* Social & Connect Icon Buttons - Positioned lower above the notice */}
            <div className="pt-8 mt-auto w-fit">
              <div className="font-bold uppercase tracking-wider text-[#850E35] text-[11px] mb-3">
                SylloMetry Socials
              </div>
              <div className="flex justify-center items-center gap-2.5">
                <a
                  href="https://github.com/Jit-codes-ez/SylloMetry"
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="SylloMetry GitHub Repository"
                  className="flex items-center justify-center w-9 h-9 rounded-xl border border-[#850E35]/20 bg-white/70 text-[#850E35] shadow-xs transition-all duration-200 hover:bg-[#850E35] hover:text-[#FFFBF1] hover:border-[#850E35] hover:shadow-md hover:scale-105 active:scale-95"
                >
                  <GithubIcon className="w-4 h-4" />
                </a>

                <a
                  href="mailto:syllometry@gmail.com"
                  aria-label="Contact SylloMetry via Email"
                  className="flex items-center justify-center w-9 h-9 rounded-xl border border-[#850E35]/20 bg-white/70 text-[#850E35] shadow-xs transition-all duration-200 hover:bg-[#850E35] hover:text-[#FFFBF1] hover:border-[#850E35] hover:shadow-md hover:scale-105 active:scale-95"
                >
                  <Mail className="w-4 h-4" />
                </a>
              </div>
            </div>
          </div>

          {/* Meet the Developers Column (Inline) */}
          <div className="md:col-span-2 md:justify-self-end">
            <div className="font-bold uppercase tracking-wider text-[#850E35] text-[11px] mb-1">
              MEET THE DEVELOPERS
            </div>
            <p className="text-[11px] text-[#850E35]/70 mb-4">
              The people behind SylloMetry
            </p>

            {developers.length > 0 && (
              <ul className="space-y-4">
                {developers.map((developer, index) => (
                  <InlineDeveloperItem
                    key={developer.id || `${developer.name}-${index}`}
                    developer={developer}
                  />
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Bottom Notice */}
        <div className="pt-6 border-t border-[#850E35]/10 flex flex-col sm:flex-row items-center justify-center gap-4 text-[#850E35]/60 text-[11px]">
          <div>
            © {new Date().getFullYear()} SylloMetry . Designed for curriculum intelligence and academic evaluation . All Rights Reserved.
          </div>
        </div>
      </div>
    </footer>
  );
}
