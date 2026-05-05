/**
 * app/page.js — Root route
 * Redirects to the Facebook proxy immediately.
 */
import { redirect } from 'next/navigation';

export default function Home() {
  redirect('/watch');
}
