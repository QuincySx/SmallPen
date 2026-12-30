;; This Source Code Form is subject to the terms of the Mozilla Public
;; License, v. 2.0. If a copy of the MPL was not distributed with this
;; file, You can obtain one at http://mozilla.org/MPL/2.0/.

(ns app.main.smallpen.tasks
  (:require
   [beicon.v2.core :as rx]))

(defn run-steps
  "Yield between batches and publish only the final result. Unsubscribing
  cancels the pending task when the user leaves the workspace."
  [initial steps]
  (rx/create
   (fn [subs]
     (let [channel (js/MessageChannel.)
           input   (.-port1 channel)
           output  (.-port2 channel)]
       (letfn [(advance [remaining state]
                 (try
                   (let [deadline (+ (js/performance.now) 8)]
                     (loop [remaining (seq remaining)
                            state     state]
                       (if-let [step (first remaining)]
                         (let [state (step state)
                               more  (rest remaining)]
                           (if (< (js/performance.now) deadline)
                             (recur (seq more) state)
                             (do
                               (set! (.-onmessage input) #(advance more state))
                               (.postMessage output nil))))
                         (do
                           (rx/push! subs state)
                           (rx/end! subs)))))
                   (catch :default cause
                     (rx/error! subs cause))))]
         (advance steps initial)
         (fn [] (.close input) (.close output)))))))
