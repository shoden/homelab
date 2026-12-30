<?php

declare(strict_types=1);

namespace OCA\ResetDates\Listener;

use OCA\Files\Event\LoadAdditionalScriptsEvent;
use OCA\ResetDates\AppInfo\Application;
use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\Util;

/** @template-implements IEventListener<LoadAdditionalScriptsEvent> */
class LoadFilesScripts implements IEventListener {
	public function handle(Event $event): void {
		if (!($event instanceof LoadAdditionalScriptsEvent)) {
			return;
		}
		// js/resetdates-main.mjs (built by `npm run build`), loaded after the Files app's own script
		Util::addScript(Application::APP_ID, 'resetdates-main', 'files');
	}
}
