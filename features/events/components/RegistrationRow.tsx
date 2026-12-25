"use client";

import { useContext, useRef, type ReactNode } from "react";
import { RegistrationSelection } from "./RegistrationDrawer";

export function RegistrationRow({ id, children }: Readonly<{ id: string; children: ReactNode }>) {
  const selection = useContext(RegistrationSelection);
  const button = useRef<HTMLButtonElement>(null);
  return <tr
    className={`cursor-pointer border-t border-line hover:bg-canvas focus-within:bg-canvas ${selection?.id === id ? "bg-canvas" : ""}`}
    onClick={() => { button.current?.focus({ preventScroll: true }); selection?.open(id); }}
  >
    <th scope="row" className="p-3">
      <button ref={button} type="button" aria-haspopup="dialog" aria-expanded={selection?.id === id}
        onClick={event => { event.stopPropagation(); selection?.open(id); }}
        className="font-semibold text-teal focus-visible:outline-2 focus-visible:outline-teal">
        {id}<span className="sr-only">, view registration details</span>
      </button>
    </th>
    {children}
  </tr>;
}
